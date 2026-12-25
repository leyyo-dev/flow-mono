import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, ServiceUnavailableError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  flowBlueprintStores,
  flowConnectors,
  flowEngine,
  flowRunStores,
  flowTasks,
  flowTaskStores,
  TaskClosedError,
  type FlowRun,
  type RunStore,
} from '@leyyo/flow-engine';
import type { BlueprintJson, NodeJson } from '@leyyo/flow-types';

// The refunds of Velo: a manager approves, a second flow pays. Processes stop and the store of the
// runs fails between the two writes that belong together.
const FQN = defineNamespace('velo.refunds');
const visited: string[] = [];
const MINUTE = 60_000;
const later = (minutes: number): Date => new Date(Date.now() + minutes * MINUTE);
let runs: RunStore;

const node = (id: string, connector: string, inputs: Record<string, unknown> = {}): NodeJson => ({
  id,
  connector,
  inputs,
});
const note = (id: string): NodeJson => node(id, 'velo.refunds.Note@1', { text: id });
const flow = (
  name: string,
  nodes: readonly NodeJson[],
  edges: readonly (readonly [string, string, string])[] = [],
): BlueprintJson => ({
  fqn: `velo.refunds.${name}`,
  version: 1,
  nodes,
  edges: edges.map(([source, sourcePort, target], i) => ({
    id: `e${String(i)}`,
    source,
    sourcePort,
    target,
  })),
});

const pay = flow('Pay', [note('pay')]);
const refund = flow(
  'Refund',
  [
    node('call', 'leyyo.flow.engine.FlowCall@1', { flow: 'velo.refunds.Pay' }),
    note('mail'),
    note('sorry'),
  ],
  [
    ['call', 'default', 'mail'],
    ['call', 'error', 'sorry'],
  ],
);
const approval = (inputs: Record<string, unknown> = {}): BlueprintJson =>
  flow(
    'Approve',
    [
      {
        ...node('ask', 'leyyo.flow.engine.Task@1', {
          assignees: { roles: ['manager'] },
          ...inputs,
        }),
        ports: [
          { name: 'approve', kind: 'positive' },
          { name: 'reject', kind: 'negative' },
        ],
      },
      note('paid'),
      note('late'),
      note('dropped'),
    ],
    [
      ['ask', 'approve', 'paid'],
      ['ask', 'timeout', 'late'],
      ['ask', 'cancelled', 'dropped'],
    ],
  );
const mina = { user: 'mina', roles: ['manager'] };

/** The next write of a run that matches fails once, as a store that is down for a moment. */
const failOnce = (method: 'insert' | 'update', isIt: (run: FlowRun) => boolean): void => {
  const { insert, update } = { insert: runs.insert.bind(runs), update: runs.update.bind(runs) };
  let hasFailed = false;
  const check = (name: typeof method, run: FlowRun): void => {
    if (!hasFailed && name === method && isIt(run)) {
      hasFailed = true;
      throw new ServiceUnavailableError('ECONNRESET');
    }
  };
  runs.insert = async (run) => {
    check('insert', run);
    return insert(run);
  };
  runs.update = async (run) => {
    check('update', run);
    return update(run);
  };
};

beforeEach(() => {
  runs = flowRunStores.attachMemory();
  // Every timer is lost, as with a process that was started again.
  const delayer = { schedule: () => Promise.resolve() };
  flowEngine.use({ delayer });
  flowTasks.useDelayer(delayer);
  flowConnectors.attach({
    fqn: FQN.of('Note'),
    version: 1,
    kind: 'action',
    sideEffects: true,
    execute: ({ input }) => {
      visited.push((input as { text: string }).text);
      return {};
    },
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowTasks.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
});

describe('waits whose end was lost', () => {
  test('[flow-t369] a wait whose timer was lost with its process is ended by the recovery', async () => {
    const wait = flow(
      'Cool',
      [node('pause', 'leyyo.flow.engine.Delay@1', { delayMs: 5 * MINUTE }), note('go')],
      [['pause', 'default', 'go']],
    );
    const run = await flowEngine.start(wait);
    assert.deepEqual([await flowEngine.recover(later(4)), visited], [0, []]);
    assert.deepEqual([await flowEngine.recover(later(6)), visited], [1, ['go']]);
    assert.equal((await flowEngine.find(run.id))?.status, 'completed');
    assert.equal(await flowEngine.recover(later(60)), 0);
  });

  test('[flow-t370] a called run whose start failed is started by the recovery, once', async () => {
    await flowEngine.activate(pay);
    failOnce('insert', (run) => run.caller !== undefined);
    await testTool.rejectionOf(flowEngine.start(refund));
    await flowEngine.recover(later(5));
    assert.deepEqual(visited, ['pay', 'mail']);
    await flowEngine.recover(later(200));
    assert.deepEqual(visited, ['pay', 'mail']);
  });

  test('[flow-t371] the end of a called run that did not reach its caller is handed over by the recovery', async () => {
    const slow = flow(
      'Pay',
      [node('bank', 'leyyo.flow.engine.Wait@1', { signal: 'bank', key: 'b1' }), note('pay')],
      [['bank', 'default', 'pay']],
    );
    await flowEngine.activate(slow);
    const run = await flowEngine.start(refund);
    failOnce('update', (r) => r.id === run.id);
    await flowEngine.signal('bank', 'b1').catch(() => undefined);
    assert.deepEqual([(await flowEngine.find(run.id))?.status, visited], ['waiting', ['pay']]);
    await flowEngine.recover(later(5));
    assert.deepEqual(
      [(await flowEngine.find(run.id))?.status, visited],
      ['completed', ['pay', 'mail']],
    );
  });

  test('[flow-t372] a callee archived between the check and the start ends the call with its error', async () => {
    await flowEngine.activate(pay);
    const store = flowBlueprintStores.get();
    let reads = 0;
    store.findLatest = () => Promise.resolve(++reads === 1 ? pay : undefined);
    const run = await flowEngine.start(refund);
    assert.deepEqual([run.status, visited], ['completed', ['sorry']]);
  });

  test('[flow-t373] an answer that did not reach the run is given again by the same call, never taken twice', async () => {
    const run = await flowEngine.start(approval());
    const id = `${run.id}:ask:1`;
    failOnce('update', (r) => r.id === run.id);
    await testTool.rejectionOf(flowTasks.complete(id, mina, 'approve'));
    assert.deepEqual([(await flowTasks.find(id))?.status, visited], ['done', []]);
    // Another answer than the one that was given stays refused.
    const other = await testTool.rejectionOf(flowTasks.complete(id, mina, 'reject'));
    assert.ok(other instanceof TaskClosedError);
    assert.equal((await flowTasks.complete(id, mina, 'approve')).result, 'approve');
    assert.deepEqual(visited, ['paid']);
    const again = await testTool.rejectionOf(flowTasks.complete(id, mina, 'approve'));
    assert.ok(again instanceof TaskClosedError);
  });

  test('[flow-t374] a task approved in time never goes by timeout, also when the run was not told', async () => {
    const run = await flowEngine.start(approval({ dueMs: 5 * MINUTE }));
    failOnce('update', (r) => r.id === run.id);
    await testTool.rejectionOf(flowTasks.complete(`${run.id}:ask:1`, mina, 'approve'));
    await flowEngine.wake(run.id, later(6));
    assert.deepEqual(visited, ['paid']);
    const output = (await flowEngine.find(run.id))?.outputs['ask'];
    assert.equal((output as { user: string }).user, 'mina');
  });

  test('[flow-t403] an answer given while the deadline closes the task wins, and the run goes on by it', async () => {
    const run = await flowEngine.start(approval({ dueMs: 5 * MINUTE }));
    const id = `${run.id}:ask:1`;
    const [told, answered] = [
      Promise.withResolvers<undefined>(),
      Promise.withResolvers<undefined>(),
    ];
    // The answer is written, its process has not told the run yet.
    flowTasks.onLogged(async (task) => {
      if (task.status === 'done') {
        answered.resolve(undefined);
        await told.promise;
      }
    });
    const store = flowTaskStores.get();
    const find = store.find.bind(store);
    let completing: Promise<unknown> | undefined;
    // The deadline reads the task, still open; mina approves before it goes on.
    const spy = vi.spyOn(store, 'find').mockImplementation(async (...args) => {
      const task = await find(...args);
      if (completing === undefined) {
        completing = flowTasks.complete(id, mina, 'approve');
        await answered.promise;
      }
      return task;
    });
    try {
      await flowEngine.wake(run.id, later(6));
    } finally {
      spy.mockRestore();
      told.resolve(undefined);
    }
    await completing;
    assert.deepEqual([(await flowTasks.find(id))?.status, visited], ['done', ['paid']]);
  });

  test('[flow-t375] the recovery tells the run of an answer or a cancellation it missed', async () => {
    const [first, second] = [
      await flowEngine.start(approval()),
      await flowEngine.start(approval()),
    ];
    failOnce('update', (r) => r.id === first.id);
    await testTool.rejectionOf(flowTasks.complete(`${first.id}:ask:1`, mina, 'approve'));
    failOnce('update', (r) => r.id === second.id);
    await testTool.rejectionOf(flowTasks.cancel(`${second.id}:ask:1`));
    assert.equal(await flowEngine.recover(later(5)), 2);
    assert.deepEqual(visited.sort(), ['dropped', 'paid']);
  });

  test('[flow-t376] the reminders and escalations whose timers were lost are caught up, each once', async () => {
    const reminded = vi.fn();
    const escalated = vi.fn();
    flowTasks.onRemind(reminded);
    flowTasks.onEscalate(escalated);
    const run = await flowEngine.start(
      approval({
        remindMs: 10 * MINUTE,
        escalations: [{ afterMs: 20 * MINUTE, assignees: { users: ['deniz'] } }],
      }),
    );
    await flowEngine.recover(later(2));
    assert.deepEqual([reminded.mock.calls.length, escalated.mock.calls.length], [0, 0]);
    await flowEngine.recover(later(30));
    await flowEngine.recover(later(31));
    assert.deepEqual([reminded.mock.calls.length, escalated.mock.calls.length], [1, 1]);
    const task = await flowTasks.find(`${run.id}:ask:1`);
    assert.deepEqual([task?.status, task?.assignees.users], ['open', ['deniz']]);
  });
});
