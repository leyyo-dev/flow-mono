import { afterEach, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace } from '@leyyo/core';
import { delayedJobs } from '@leyyo/delayed';
import { memoryDelayedStore } from '@leyyo/delayed/testing';
import { entityContext } from '@leyyo/entity';
import { MemoryEntityStore } from '@leyyo/entity/testing';
import { delayedDelayer, entityBlueprintStore, entityRunStore } from '@leyyo/flow-entity';
import { flowConnectors, flowEngine, RunChangedError, type FlowRun } from '@leyyo/flow-engine';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';
import { testTool } from '@leyyo/core/testing';

// The web shop of Velo waits for a bank transfer, its runs kept as entity records and its waits
// woken by delayed jobs.
const FQN = defineNamespace('velo.shop');
const DAY = 86_400_000;
const visited: string[] = [];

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
const awaitPayment: BlueprintJson = {
  fqn: 'velo.shop.AwaitPayment',
  version: 1,
  nodes: [
    note('placed'),
    node('paid', 'leyyo.flow.engine.Wait@1', {
      signal: 'order-paid',
      key: '{{$input.orderId}}',
      timeoutMs: 3 * DAY,
    }),
    note('ship'),
    note('remind'),
  ],
  edges: [
    edge('placed', 'default', 'paid'),
    edge('paid', 'default', 'ship'),
    edge('paid', 'timeout', 'remind'),
  ],
};
const runs = entityRunStore();

beforeAll(async () => {
  await MemoryEntityStore.create().attach().connect();
  entityContext.use({ client: () => 'shop', user: () => 'mina' });
});

beforeEach(() => {
  delayedJobs.use(memoryDelayedStore());
  flowEngine.use({
    runs,
    blueprints: entityBlueprintStore(),
    delayer: delayedDelayer('leyyo.flow.engine', (id, at) => flowEngine.wake(id, new Date(at))),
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
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  delayedJobs.$testReset();
  visited.length = 0;
});

describe('runs on entities', () => {
  test('[flow-t115] a run waits in an entity record and its signal finds it by a query', async () => {
    const run = await flowEngine.start(awaitPayment, { input: { orderId: 'o-1' } });
    assert.equal((await runs.find(run.id))?.status, 'waiting');
    assert.equal(await flowEngine.signal('order-paid', 'o-1', { amount: 90 }), 1);
    const done = await runs.find(run.id);
    assert.deepEqual([done?.status, visited], ['completed', ['placed', 'ship']]);
  });

  test('[flow-t116] a delayed job wakes a run at its time, past restarts', async () => {
    const run = await flowEngine.start(awaitPayment, { input: { orderId: 'o-2' } });
    await delayedJobs.runDue(new Date(Date.now() + 4 * DAY));
    for (let index = 0; index < 50 && visited.length < 2; index++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(
      [(await runs.find(run.id))?.status, visited],
      ['completed', ['placed', 'remind']],
    );
  });

  test('[flow-t117] a write of an old revision is RunChangedError, and a stale run is found', async () => {
    const run = await flowEngine.start(awaitPayment, { input: { orderId: 'o-3' } });
    const error = await testTool.rejectionOf(runs.update({ ...run, revision: 1 }));
    assert.ok(error instanceof RunChangedError);
    const stale: FlowRun = {
      ...run,
      id: 'run-stale',
      status: 'running',
      owner: 'dead-pod',
      leaseUntil: new Date(Date.now() - 1000).toISOString(),
      revision: 1,
    };
    await runs.insert(stale);
    const found = await runs.findStale(new Date().toISOString());
    assert.deepEqual(
      found.map((r) => r.id),
      ['run-stale'],
    );
  });
});
