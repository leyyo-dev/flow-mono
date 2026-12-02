import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace } from '@leyyo/core';
import { flowConnectors, flowEngine, flowTasks, type FlowRun } from '@leyyo/flow-engine';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';

// The shop's order flow runs branches side by side: a step of one branch is still running when a
// signal, a time, a task's answer or the end of a called flow comes for another.
const FQN = defineNamespace('velo.shop');
const DAY = 86_400_000;
const visited: string[] = [];
const scheduled: { readonly id: string; readonly at: string }[] = [];

/** A step that stops until the test opens it, so something can come while the run is driven. */
interface Gate {
  /** Resolves when the step has started. */
  readonly entered: Promise<void>;
  /** Lets the step answer. */
  open(): void;
}
let closed: { enter: () => void; opened: Promise<void> } | undefined;

const closeGate = (): Gate => {
  let enter = (): void => undefined;
  let open = (): void => undefined;
  const entered = new Promise<void>((resolve) => (enter = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  closed = { enter, opened };
  return { entered, open };
};

const node = (id: string, connector: string, inputs: Record<string, unknown> = {}): NodeJson => ({
  id,
  connector,
  inputs,
});
const note = (id: string): NodeJson => node(id, 'velo.shop.Note@1', { text: id });
const slow = (id: string): NodeJson => node(id, 'velo.shop.Slow@1', { text: id });
const edge = (source: string, sourcePort: string, target: string): EdgeJson => ({
  id: `${source}-${sourcePort}-${target}`,
  source,
  sourcePort,
  target,
});
const flow = (fqn: string, nodes: NodeJson[], edges: EdgeJson[]): BlueprintJson => ({
  fqn: `velo.shop.${fqn}`,
  version: 1,
  nodes,
  edges,
});
const count = (text: string): number => visited.filter((v) => v === text).length;
const ended = async (id: string): Promise<[string | undefined, unknown]> => {
  const run = await flowEngine.find(id);
  return [run?.status, run?.inbox];
};

beforeEach(() => {
  flowEngine.use({
    delayer: {
      schedule: (id, at) => {
        scheduled.push({ id, at });
        return Promise.resolve();
      },
    },
  });
  flowConnectors.attach({
    fqn: FQN.of('Note'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: ({ input }) => {
      visited.push((input as { text: string }).text);
      return {};
    },
  });
  flowConnectors.attach({
    fqn: FQN.of('Slow'),
    version: 1,
    kind: 'action',
    sideEffects: true,
    execute: async ({ input }) => {
      visited.push((input as { text: string }).text);
      const gate = closed;
      closed = undefined;
      if (gate !== undefined) {
        gate.enter();
        await gate.opened;
      }
      return {};
    },
  });
  // Moves the clock by a millisecond, so the next wait of the same duration ends a little later.
  flowConnectors.attach({
    fqn: FQN.of('Tick'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: () => {
      vi.setSystemTime(Date.now() + 1);
      return {};
    },
  });
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
  scheduled.length = 0;
  closed = undefined;
});

describe('the inbox of a run', () => {
  /** Two branches wait a day each; the second starts a millisecond later. */
  const twoDays = flow(
    'TwoReminders',
    [
      note('placed'),
      node('wait-1', 'leyyo.flow.engine.Delay@1', { delayMs: DAY }),
      node('tick', 'velo.shop.Tick@1'),
      node('wait-2', 'leyyo.flow.engine.Delay@1', { delayMs: DAY }),
      slow('remind-1'),
      note('remind-2'),
    ],
    [
      edge('placed', 'default', 'wait-1'),
      edge('placed', 'default', 'tick'),
      edge('tick', 'default', 'wait-2'),
      edge('wait-1', 'default', 'remind-1'),
      edge('wait-2', 'default', 'remind-2'),
    ],
  );

  test('[flow-t224] two parallel waits of the same duration both go on, also when their wakes race', async () => {
    // The second wake comes while the first one's branch is still running.
    const run = await flowEngine.start(twoDays);
    const [first, second] = scheduled;
    assert.ok(first !== undefined && second !== undefined && first.at < second.at);
    const gate = closeGate();
    const woken = flowEngine.wake(run.id, new Date(first.at));
    await gate.entered;
    assert.equal((await flowEngine.wake(run.id, new Date(second.at)))?.status, 'running');
    gate.open();
    await woken;
    assert.deepEqual(await ended(run.id), ['completed', undefined]);
    assert.deepEqual([count('remind-1'), count('remind-2')], [1, 1]);

    // Both wakes read the waiting run at once; the one that writes second reads it again.
    visited.length = 0;
    scheduled.length = 0;
    const again = await flowEngine.start(twoDays);
    await Promise.all(scheduled.map((s) => flowEngine.wake(s.id, new Date(s.at))));
    assert.deepEqual(await ended(again.id), ['completed', undefined]);
    assert.deepEqual([count('remind-1'), count('remind-2')], [1, 1]);
  });

  test('[flow-t225] a signal racing a write of the run is never lost and never taken twice', async () => {
    const payment = flow(
      'AwaitPayment',
      [
        note('placed'),
        node('paid', 'leyyo.flow.engine.Wait@1', { signal: 'order-paid', key: '{{$input.order}}' }),
        slow('reserve'),
        note('ship'),
      ],
      [
        edge('placed', 'default', 'paid'),
        edge('placed', 'default', 'reserve'),
        edge('paid', 'default', 'ship'),
      ],
    );
    // While the other branch's step runs, the signal comes twice: the first ends the wait, the
    // second finds it ended.
    const gate = closeGate();
    const started = flowEngine.start(payment, { input: { order: 'o-1' } });
    await gate.entered;
    assert.equal(await flowEngine.signal('order-paid', 'o-1', { amount: 950 }), 1);
    assert.equal(await flowEngine.signal('order-paid', 'o-1', { amount: 1 }), 1);
    gate.open();
    const run: FlowRun = await started;
    assert.deepEqual(
      [run.status, run.inbox, count('reserve'), count('ship'), run.outputs['paid']],
      ['completed', undefined, 1, 1, { amount: 950 }],
    );

    // Two signals at once for a waiting run: one takes it, the other reads it again.
    visited.length = 0;
    const waiting = await flowEngine.start(
      flow(
        'AwaitTransfer',
        [
          node('paid', 'leyyo.flow.engine.Wait@1', { signal: 'order-paid', key: 'o-2' }),
          note('ship'),
        ],
        [edge('paid', 'default', 'ship')],
      ),
    );
    assert.equal(waiting.status, 'waiting');
    await Promise.all([
      flowEngine.signal('order-paid', 'o-2', { amount: 1 }),
      flowEngine.signal('order-paid', 'o-2', { amount: 2 }),
    ]);
    assert.deepEqual(await ended(waiting.id), ['completed', undefined]);
    assert.equal(count('ship'), 1);
  });

  test("[flow-t226] the end of a called flow that comes while its caller's other branch runs goes on", async () => {
    await flowEngine.activate(
      flow(
        'Payment',
        [
          node('bank', 'leyyo.flow.engine.Wait@1', { signal: 'bank', key: '{{$input.order}}' }),
          note('charged'),
        ],
        [edge('bank', 'default', 'charged')],
      ),
    );
    const order = flow(
      'Order',
      [
        note('placed'),
        node('pay', 'leyyo.flow.engine.FlowCall@1', {
          flow: 'velo.shop.Payment@1',
          input: { order: 'o-3' },
        }),
        slow('reserve'),
        note('ship'),
      ],
      [
        edge('placed', 'default', 'pay'),
        edge('placed', 'default', 'reserve'),
        edge('pay', 'default', 'ship'),
      ],
    );
    const gate = closeGate();
    const started = flowEngine.start(order);
    await gate.entered;
    // The callee ends while the caller's step runs: its end waits in the caller's inbox.
    assert.equal(await flowEngine.signal('bank', 'o-3', { ref: 'b-9' }), 1);
    gate.open();
    const run = await started;
    assert.deepEqual(
      [run.status, run.inbox, visited, run.outputs['pay']],
      [
        'completed',
        undefined,
        ['placed', 'reserve', 'charged', 'ship'],
        { bank: { ref: 'b-9' }, charged: null },
      ],
    );
  });

  test("[flow-t227] a task's answer that comes while the run's other branch runs leads the run", async () => {
    const refund = flow(
      'Refund',
      [
        note('asked'),
        {
          ...node('approve', 'leyyo.flow.engine.Task@1', {
            title: { en: 'Refund' },
            assignees: { users: ['mert'] },
          }),
          ports: [
            { name: 'approve', kind: 'positive' },
            { name: 'reject', kind: 'negative' },
          ],
        },
        slow('restock'),
        note('refunded'),
        note('refused'),
      ],
      [
        edge('asked', 'default', 'approve'),
        edge('asked', 'default', 'restock'),
        edge('approve', 'approve', 'refunded'),
        edge('approve', 'reject', 'refused'),
      ],
    );
    const gate = closeGate();
    const started = flowEngine.start(refund);
    await gate.entered;
    const [task] = (await flowTasks.inbox({ user: 'mert' })).items;
    assert.ok(task !== undefined);
    await flowTasks.complete(task.id, { user: 'mert' }, 'approve');
    gate.open();
    const run = await started;
    assert.deepEqual(
      [run.status, run.inbox, visited],
      ['completed', undefined, ['asked', 'restock', 'refunded']],
    );
  });
});
