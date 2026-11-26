import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  ConflictError,
  defineNamespace,
  ServiceUnavailableError,
  type DeveloperError,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  flowConnectors,
  flowEngine,
  memoryBlueprintStore,
  memoryRunStore,
  type FlowRun,
} from '@leyyo/flow-engine';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';

// The web shop of Velo waits for a bank transfer before it ships an order, and reminds the
// customer when the money does not come within three days.
const FQN = defineNamespace('velo.shop');
const DAY = 86_400_000;
const visited: string[] = [];
const scheduled: [string, string][] = [];
let failuresLeft = 0;

const node = (id: string, connector: string, inputs: Record<string, unknown> = {}): NodeJson => ({
  id,
  connector,
  inputs,
});
const note = (id: string): NodeJson => node(id, 'velo.shop.Note@1', { text: id });
const edge = (source: string, sourcePort: string, target: string): EdgeJson => ({
  id: `${source}-${sourcePort}-${target}`,
  source,
  sourcePort,
  target,
});
const flow = (nodes: NodeJson[], edges: EdgeJson[]): BlueprintJson => ({
  fqn: 'velo.shop.AwaitPayment',
  version: 1,
  nodes,
  edges,
});

const awaitPayment = flow(
  [
    note('placed'),
    node('paid', 'leyyo.flow.engine.Wait@1', {
      signal: 'order-paid',
      key: '{{$input.orderId}}',
      timeoutMs: 3 * DAY,
    }),
    note('ship'),
    note('remind'),
  ],
  [
    edge('placed', 'default', 'paid'),
    edge('paid', 'default', 'ship'),
    edge('paid', 'timeout', 'remind'),
  ],
);

beforeEach(() => {
  flowEngine.use({
    delayer: {
      schedule: (runId, at) => {
        scheduled.push([runId, at]);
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
    fqn: FQN.of('Charge'),
    version: 1,
    kind: 'action',
    sideEffects: true,
    defaults: { retry: { times: 2, delayMs: 0 } },
    execute: ({ input }) => {
      if ((input as { refuse?: boolean }).refuse === true) {
        throw new ConflictError('The card was declined');
      }
      if (failuresLeft > 0) {
        failuresLeft--;
        throw new ServiceUnavailableError('payments busy');
      }
      visited.push('charged');
      return {};
    },
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
  scheduled.length = 0;
  failuresLeft = 0;
});

describe('waits', () => {
  test('[flow-t99] a Delay makes the run wait until the delayer wakes it at its time', async () => {
    const run = await flowEngine.start(
      flow(
        [note('a'), node('pause', 'leyyo.flow.engine.Delay@1', { delayMs: DAY }), note('b')],
        [edge('a', 'default', 'pause'), edge('pause', 'default', 'b')],
      ),
    );
    assert.deepEqual([run.status, visited, scheduled.length], ['waiting', ['a'], 1]);
    assert.equal((await flowEngine.wake(run.id, new Date(Date.now() + 1000)))?.status, 'waiting');
    const woken = await flowEngine.wake(run.id, new Date(Date.now() + 2 * DAY));
    assert.deepEqual([woken?.status, visited], ['completed', ['a', 'b']]);
  });

  test('[flow-t100] a Wait goes on by default with the data of its signal', async () => {
    const run = await flowEngine.start(awaitPayment, { input: { orderId: 'o-7' } });
    assert.equal(run.status, 'waiting');
    assert.equal(await flowEngine.signal('order-paid', 'o-8'), 0);
    assert.equal(await flowEngine.signal('order-paid', 'o-7', { amount: 950 }), 1);
    const done = await flowEngine.find(run.id);
    assert.deepEqual(
      [done?.status, visited, done?.outputs['paid']],
      ['completed', ['placed', 'ship'], { amount: 950 }],
    );
  });

  test('[flow-t101] a Wait whose time passes goes on by timeout', async () => {
    const run = await flowEngine.start(awaitPayment, { input: { orderId: 'o-9' } });
    const woken = await flowEngine.wake(run.id, new Date(Date.now() + 4 * DAY));
    assert.deepEqual([woken?.status, visited], ['completed', ['placed', 'remind']]);
    assert.equal(await flowEngine.signal('order-paid', 'o-9'), 0);
  });

  test('[flow-t102] other branches go on while one waits; the run waits when only waits are left', async () => {
    const run = await flowEngine.start(
      flow(
        [
          note('start'),
          node('pause', 'leyyo.flow.engine.Delay@1', { delayMs: DAY }),
          note('mail'),
          note('later'),
        ],
        [
          edge('start', 'default', 'pause'),
          edge('start', 'default', 'mail'),
          edge('pause', 'default', 'later'),
        ],
      ),
    );
    assert.deepEqual([run.status, visited], ['waiting', ['start', 'mail']]);
  });
});

describe('recovery and retries', () => {
  test('[flow-t103] recover takes over a running run whose owner died and finishes it', async () => {
    const runs = memoryRunStore();
    const blueprints = memoryBlueprintStore();
    flowEngine.use({ runs, blueprints });
    const blueprint = flow([note('a'), note('b')], [edge('a', 'default', 'b')]);
    await blueprints.save(blueprint);
    const stuck: FlowRun = {
      id: 'run-dead',
      flow: 'velo.shop.AwaitPayment@1',
      status: 'running',
      input: null,
      ctx: {},
      settings: {},
      outputs: { a: null },
      queue: [{ node: 'b', from: 'a' }],
      waits: [],
      states: {},
      visits: { a: 1 },
      steps: 1,
      owner: 'dead-pod',
      leaseUntil: new Date(Date.now() - 1000).toISOString(),
      startedAt: new Date().toISOString(),
      revision: 3,
    };
    await runs.insert(stuck);
    assert.equal(await flowEngine.recover(), 1);
    const done = await runs.find('run-dead');
    assert.deepEqual([done?.status, visited, done?.owner], ['completed', ['b'], undefined]);
    assert.equal(await flowEngine.recover(), 0);
  });

  test('[flow-t104] a step is tried again by its connector defaults; a refusal is not', async () => {
    failuresLeft = 2;
    const run = await flowEngine.start(flow([node('pay', 'velo.shop.Charge@1')], []));
    assert.deepEqual([run.status, visited], ['completed', ['charged']]);
    const refused = await flowEngine.start({
      ...flow([node('pay', 'velo.shop.Charge@1', { refuse: true })], []),
      version: 2,
    });
    assert.deepEqual([refused.status, refused.error?.name], ['failed', 'leyyo.core.ConflictError']);
  });

  test('[flow-t118] a failed run keeps no waits: a later signal does not bring it back', async () => {
    const run = await flowEngine.start(
      flow(
        [
          note('start'),
          node('paid', 'leyyo.flow.engine.Wait@1', { signal: 'order-paid', key: 'o-5' }),
          node('pay', 'velo.shop.Charge@1', { refuse: true }),
          note('ship'),
        ],
        [
          edge('start', 'default', 'paid'),
          edge('start', 'default', 'pay'),
          edge('paid', 'default', 'ship'),
        ],
      ),
    );
    assert.deepEqual([run.status, run.waits], ['failed', []]);
    assert.equal(await flowEngine.signal('order-paid', 'o-5'), 0);
    assert.equal((await flowEngine.find(run.id))?.status, 'failed');
  });

  test('[flow-t120] a step slower than its connector timeoutMs fails with StepTimeoutError', async () => {
    flowConnectors.attach({
      fqn: FQN.of('Slow'),
      version: 1,
      kind: 'action',
      sideEffects: false,
      defaults: { timeoutMs: 20 },
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return {};
      },
    });
    const run = await flowEngine.start(flow([node('slow', 'velo.shop.Slow@1')], []));
    assert.deepEqual(
      [run.status, run.error?.name],
      ['failed', 'leyyo.flow.engine.StepTimeoutError'],
    );
  });

  test('[flow-t183] a version is kept as it was first started; other contents under it are refused', async () => {
    failuresLeft = 0;
    await flowEngine.start(flow([node('pay', 'velo.shop.Charge@1')], []));
    const changed = await testTool.rejectionOf(
      flowEngine.start(flow([node('pay', 'velo.shop.Charge@1', { refuse: true })], [])),
    );
    assert.equal((changed as DeveloperError).code, 'leyyo.flow.engine.changed-version');
    const again = await flowEngine.start(flow([node('pay', 'velo.shop.Charge@1')], []));
    assert.equal(again.status, 'completed');
  });
});
