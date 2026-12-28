import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { ConflictError, defineNamespace, getFqn, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  FlowCallDepthError,
  flowConnectors,
  flowEngine,
  flowExports,
  flowRunStores,
  FlowRunCancelledError,
  type RunStore,
  type FlowRun,
} from '@leyyo/flow-engine';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';

// The order flow of the shop calls the payment flow, which other flows call too.
const FQN = defineNamespace('velo.shop');
const visited: string[] = [];

/** A card the bank refuses. */
class CardRefusedError extends ConflictError {}

const node = (id: string, connector: string, inputs: Record<string, unknown> = {}): NodeJson => ({
  id,
  connector,
  inputs,
});
const note = (id: string, text: string): NodeJson => node(id, 'velo.shop.Note@1', { text });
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

/** The payment: a note of the amount, a wait for the bank when asked, a refusal when asked. */
const payment = flow(
  'Payment',
  [
    note('charge', 'charged {{$input.amount}} for {{$ctx.tenant}}'),
    {
      ...node('bank', 'leyyo.flow.engine.If@1', {
        branches: [{ port: 'wait', all: [{ value: '{{$input.isSlow}}', op: 'true' }] }],
      }),
      ports: [{ name: 'wait', kind: 'neutral' }],
    },
    node('confirm', 'leyyo.flow.engine.Wait@1', { signal: 'bank', key: '{{$input.order}}' }),
    node('refuse', 'velo.shop.Refuse@1', { isRefused: '{{$input.isRefused}}' }),
  ],
  [
    edge('charge', 'default', 'bank'),
    edge('bank', 'wait', 'confirm'),
    edge('bank', 'default', 'refuse'),
  ],
);

/** The order: calls the payment and ships with what it charged, or notes the failure. */
const order = (inputs: Record<string, unknown>, hasErrorEdge = true): BlueprintJson =>
  flow(
    'Order',
    [
      node('pay', 'leyyo.flow.engine.FlowCall@1', {
        flow: 'velo.shop.Payment@1',
        input: { amount: '{{$input.amount}}', order: 'o-1', ...inputs },
      }),
      note('ship', 'ship after {{pay.charge.text}}'),
      note('failed', 'failed with {{pay.error.name}}'),
    ],
    [edge('pay', 'default', 'ship'), ...(hasErrorEdge ? [edge('pay', 'error', 'failed')] : [])],
  );

/** The run that a run's FlowCall node started. */
/** The id of the run that a run's FlowCall node started: the step key of the node's first visit. */
const calleeId = (runId: string, nodeId = 'pay'): string => `${runId}:${nodeId}:1`;
const calleeOf = async (run: FlowRun, nodeId = 'pay'): Promise<FlowRun | undefined> =>
  flowEngine.find(calleeId(run.id, nodeId));

beforeEach(async () => {
  flowConnectors.attach({
    fqn: FQN.of('Note'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: ({ input }) => {
      const { text } = input as { text: string };
      visited.push(text);
      return { output: { text } };
    },
  });
  flowConnectors.attach({
    fqn: FQN.of('Refuse'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: ({ input }) => {
      if ((input as { isRefused?: boolean }).isRefused === true) {
        throw new CardRefusedError({});
      }
      return {};
    },
  });
  await flowEngine.activate(payment);
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
});

describe('flows that call flows', () => {
  test('[flow-t140] a waiting call runs the callee as a run of its own and goes on with its outputs', async () => {
    const run = await flowEngine.start(order({}), {
      input: { amount: 90 },
      ctx: { tenant: 'velo' },
    });
    const callee = await calleeOf(run);
    assert.deepEqual(
      [run.status, callee?.status, callee?.caller, visited],
      [
        'completed',
        'completed',
        { run: run.id, node: 'pay', root: run.id, depth: 1, isWaiting: true },
        ['charged 90 for velo', 'ship after charged 90 for velo'],
      ],
    );
  });

  test('[flow-t141] a caller waits while its callee waits, and goes on when the callee ends', async () => {
    const run = await flowEngine.start(order({ isSlow: true }), { input: { amount: 40 } });
    assert.equal(run.status, 'waiting');
    assert.equal(await flowEngine.signal('bank', 'o-1'), 1);
    const [caller, callee] = [await flowEngine.find(run.id), await calleeOf(run)];
    assert.deepEqual([caller?.status, callee?.status], ['completed', 'completed']);
    assert.equal(visited.at(-1), 'ship after charged 40 for ');
  });

  test('[flow-t142] a failed callee leads its caller by error, or fails it without an error edge', async () => {
    const handled = await flowEngine.start(order({ isRefused: true }), { input: { amount: 5 } });
    const name = getFqn(CardRefusedError) ?? CardRefusedError.name;
    assert.deepEqual(
      [handled.status, (await calleeOf(handled))?.status, visited.at(-1)],
      ['completed', 'failed', `failed with ${name}`],
    );
    const unhandled = await flowEngine.start(
      { ...order({ isRefused: true }, false), version: 2 },
      { input: {} },
    );
    assert.deepEqual(
      [unhandled.status, unhandled.error?.name, unhandled.error?.node],
      ['failed', name, 'pay'],
    );
  });

  test('[flow-t143] a started call goes on at once with the callee run id; its end never comes back', async () => {
    const run = await flowEngine.start(order({ isSlow: true }), { input: { amount: 7 } });
    const blueprint = order({ isSlow: true });
    const started = await flowEngine.start(
      {
        ...blueprint,
        fqn: 'velo.shop.Fire',
        nodes: blueprint.nodes.map((n) =>
          n.id === 'pay' ? { ...n, inputs: { ...n.inputs, mode: 'start' } } : n,
        ),
        edges: [edge('pay', 'default', 'ship')],
      },
      { input: { amount: 8 } },
    );
    const callee = await calleeOf(started);
    assert.deepEqual(
      [started.status, started.outputs['pay'], callee?.status, callee?.caller?.isWaiting],
      ['completed', { runId: callee?.id }, 'waiting', false],
    );
    // The bank answers both payments; only the waiting order goes on.
    assert.equal(await flowEngine.signal('bank', 'o-1'), 2);
    assert.equal((await flowEngine.find(run.id))?.status, 'completed');
    assert.equal((await flowEngine.find(started.id))?.revision, started.revision);
  });

  test('[flow-t259] a call whose callee run id is taken starts no second callee', async () => {
    // An earlier try of the step started the callee: its run is there under the step key.
    const runs = flowRunStores.attachMemory('raw');
    const insert = async (run: FlowRun): Promise<void> => {
      await runs.insert(run);
      if (run.flow.startsWith('velo.shop.Order')) {
        await runs.insert({ ...run, id: calleeId(run.id), flow: 'velo.shop.Payment@1', queue: [] });
      }
    };
    const store = new Proxy(runs, {
      get: (target, key: keyof RunStore) =>
        key === 'insert' ? insert : (target[key] as (...args: unknown[]) => unknown).bind(target),
    });
    flowRunStores.attach('main', store);
    const run = await flowEngine.start(order({}), { input: { amount: 9 } });
    const callee = await calleeOf(run);
    assert.deepEqual(
      [run.status, callee?.flow, callee?.revision, visited],
      ['waiting', 'velo.shop.Payment@1', 1, []],
    );
  });

  test('[flow-t144] calls deeper than maxCallDepth fail with FlowCallDepthError', async () => {
    flowEngine.configure({ maxCallDepth: 3 });
    const self = flow(
      'Again',
      [
        node('again', 'leyyo.flow.engine.FlowCall@1', {
          flow: '{{$input.self}}',
          input: { self: '{{$input.self}}' },
        }),
      ],
      [],
    );
    await flowEngine.activate(self);
    const run = await flowEngine.start(self, { input: { self: 'velo.shop.Again@1' } });
    const third = await flowEngine.find(
      calleeId(calleeId(calleeId(run.id, 'again'), 'again'), 'again'),
    );
    assert.deepEqual(
      [run.status, run.error?.name, third?.caller?.depth, third?.status],
      ['failed', getFqn(FlowCallDepthError), 3, 'failed'],
    );
  });

  test('[flow-t145] the calls of a blueprint are checked: a version, a kept callee, no cycle', async () => {
    const codeOf = async (work: Promise<unknown>): Promise<unknown> =>
      ((await testTool.rejectionOf(work)) as DeveloperError).code;
    const caller = (fqn: string, callee: string): BlueprintJson =>
      flow(fqn, [node('call', 'leyyo.flow.engine.FlowCall@1', { flow: callee })], []);
    assert.throws(
      () => {
        flowEngine.check(caller('BadName', 'not a flow'));
      },
      (e: unknown) => (e as DeveloperError).code === 'leyyo.flow.engine.invalid-blueprint',
    );
    assert.equal(
      await codeOf(flowEngine.checkCalls(caller('Lost', 'velo.shop.None@1'))),
      'leyyo.flow.engine.unknown-flow',
    );
    await flowEngine.activate(caller('B', 'velo.shop.A@1'));
    assert.equal(
      await codeOf(flowEngine.checkCalls(caller('A', 'velo.shop.B@1'))),
      'leyyo.flow.engine.call-cycle',
    );
    await flowEngine.checkCalls(order({}));
  });

  test('[flow-t146] cancelling a caller cancels its callee; cancelling a callee leads its caller by error', async () => {
    const first = await flowEngine.start(order({ isSlow: true }), { input: {} });
    const cancelled = await flowEngine.cancel(first.id);
    assert.deepEqual(
      [cancelled?.status, (await calleeOf(first))?.status, await flowEngine.signal('bank', 'o-1')],
      ['cancelled', 'cancelled', 0],
    );
    // The signal above is of the run before: one that starts later does not take it.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await flowEngine.start(order({ isSlow: true }), { input: {} });
    await flowEngine.cancel(calleeId(second.id));
    assert.deepEqual(
      [(await flowEngine.find(second.id))?.status, visited.at(-1)],
      ['completed', `failed with ${getFqn(FlowRunCancelledError) ?? ''}`],
    );
  });

  test('[flow-t206] a call without a version runs the latest published version and keeps it for the run', async () => {
    const newer: BlueprintJson = { ...payment, version: 2 };
    await flowEngine.activate(newer);
    const blueprint = order({});
    const latest: BlueprintJson = {
      ...blueprint,
      fqn: 'velo.shop.Latest',
      nodes: blueprint.nodes.map((n) =>
        n.id === 'pay' ? { ...n, inputs: { ...n.inputs, flow: 'velo.shop.Payment' } } : n,
      ),
    };
    await flowEngine.checkCalls(latest);
    const run = await flowEngine.start(latest, { input: { amount: 3 } });
    assert.deepEqual(
      [run.status, (await calleeOf(run))?.flow],
      ['completed', 'velo.shop.Payment@2'],
    );
  });

  test('[flow-t207] a manifest carries the flows, the flows they call, their connectors and samples', async () => {
    const manifest = await flowExports.manifest([order({})], {
      samples: { 'velo.shop.Order@1': { pay: { ok: { output: {} } } } },
    });
    assert.deepEqual(
      [manifest.flows.map((b) => `${b.fqn}@${String(b.version)}`), manifest.connectors],
      [
        ['velo.shop.Order@1', 'velo.shop.Payment@1'],
        [
          'leyyo.flow.engine.FlowCall@1',
          'leyyo.flow.engine.If@1',
          'leyyo.flow.engine.Wait@1',
          'velo.shop.Note@1',
          'velo.shop.Refuse@1',
        ],
      ],
    );
    assert.deepEqual(Object.keys(manifest.samples ?? {}), ['velo.shop.Order@1']);
  });

  test('[flow-t208] the preflight names what stops an import; an import keeps the flows', async () => {
    const manifest = await flowExports.manifest([order({})]);
    flowEngine.$testReset();
    assert.deepEqual(await flowExports.preflight(manifest), []);
    assert.deepEqual(await flowExports.import(manifest), [
      'velo.shop.Order@1',
      'velo.shop.Payment@1',
    ]);
    const changed = {
      ...manifest,
      flows: [{ ...payment, label: { en: 'Changed' } }],
      connectors: ['velo.shop.Gone@1'],
    };
    const problems = await flowExports.preflight(changed);
    assert.deepEqual(problems.length, 2);
    assert.match(problems[0] ?? '', /Gone@1 is not attached/);
    assert.match(problems[1] ?? '', /kept here with other contents/);
    const refused = await testTool.rejectionOf(flowExports.import(changed));
    assert.equal((refused as DeveloperError).code, 'leyyo.flow.engine.import-refused');
  });

  /**
   * A flow that calls itself twice, 25 runs allowed below its root; every start takes `startMs`.
   * Answers the runs started, the count of the root, and whether a call was refused.
   */
  const forkToTheLimit = async (leaseMs: number, startMs: number): Promise<unknown[]> => {
    const runs = flowRunStores.attachMemory();
    const inserted: string[] = [];
    const insert = runs.insert.bind(runs);
    runs.insert = async (run) => {
      inserted.push(run.id);
      await new Promise((resolve) => setTimeout(resolve, startMs));
      return insert(run);
    };
    const call = (id: string): NodeJson =>
      node(id, 'leyyo.flow.engine.FlowCall@1', {
        flow: '{{$input.flow}}',
        mode: 'start',
        input: '{{$input}}',
      });
    const fork = flow(
      'Fork',
      [note('start', 'fork'), call('left'), call('right')],
      [edge('start', 'default', 'left'), edge('start', 'default', 'right')],
    );
    flowEngine.configure({ maxCallDepth: 8, maxCalledRuns: 25, leaseMs });
    const root = await flowEngine.start(fork, { input: { flow: 'velo.shop.Fork@1' } });
    const failed = (await Promise.all(inserted.map((id) => runs.find(id)))).filter(
      (r) => r?.status === 'failed',
    );
    return [
      inserted.length,
      (await runs.find(root.id))?.called,
      failed.some((r) => r?.error?.name === 'leyyo.flow.engine.FlowCallLimitError'),
    ];
  };

  test('[flow-t360] a flow that calls itself twice starts no more than maxCalledRuns runs below its root', async () => {
    assert.deepEqual(await forkToTheLimit(60_000, 0), [26, 25, true]);
  });

  test('[flow-t408] the runs below a root stay counted while the root renews its lease', async () => {
    assert.deepEqual(await forkToTheLimit(30, 15), [26, 25, true]);
  });
});
