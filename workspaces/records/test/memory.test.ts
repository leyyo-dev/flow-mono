import { afterEach, beforeAll, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, defineNamespace, SchemaConfig } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { entityStores, type EntityStore } from '@leyyo/entity';
import { MemoryEntityStore } from '@leyyo/entity/testing';
import {
  FlowEngineHost,
  flowConnectors,
  flowEngine,
  memoryRunStore,
  RunChangedError,
} from '@leyyo/flow-engine';
import { recordsRunStore, type RecordsRunStore } from '@leyyo/flow-records';
import type { BlueprintJson } from '@leyyo/flow-types';
import { paidWait, runStoreSuite, shopRun } from './run-store-suite.ts';
import { schemaRaceTest } from './schema-race.ts';

let count = 0;

/** A connected memory entity store of its own. */
async function memoryEntityStore(): Promise<EntityStore> {
  count++;
  const entity = MemoryEntityStore.create(`flow-${String(count)}`).attach();
  await entity.connect();
  return entity;
}

/** A records store, its schema made and opened, on a new memory entity store. */
async function memoryStore(): Promise<{
  readonly store: RecordsRunStore;
  readonly entity: EntityStore;
}> {
  const entity = await memoryEntityStore();
  const store = recordsRunStore({ store: entity.name });
  await store.applySchema();
  await store.open();
  return { store, entity };
}

// The web shop of Velo waits for a bank transfer before it ships.
const FQN = defineNamespace('velo.shop');
const visited: string[] = [];
const awaitPayment: BlueprintJson = {
  fqn: 'velo.shop.AwaitPayment',
  version: 1,
  nodes: [
    { id: 'placed', connector: 'velo.shop.Note@1', inputs: { text: 'placed' } },
    {
      id: 'paid',
      connector: 'leyyo.flow.engine.Wait@1',
      inputs: { signal: 'order-paid', key: '{{$input.orderId}}', timeoutMs: 86_400_000 },
    },
    { id: 'ship', connector: 'velo.shop.Note@1', inputs: { text: 'ship' } },
  ],
  edges: [
    { id: 'e1', source: 'placed', sourcePort: 'default', target: 'paid' },
    { id: 'e2', source: 'paid', sourcePort: 'default', target: 'ship' },
  ],
};

beforeAll(() => {
  // The table prefix is read from the config; outside a lifecycle the tests load it.
  if (!config.isLoaded) {
    config.load({ sources: [testTool.source({})] });
  }
});

beforeEach(() => {
  entityStores.$testReset();
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
});

runStoreSuite('memory (the engine)', () => Promise.resolve(memoryRunStore()));
runStoreSuite('records on memory', async () => (await memoryStore()).store);

schemaRaceTest('memory', async () => {
  const name = (await memoryEntityStore()).name;
  return Promise.allSettled(
    [1, 2].map((): Promise<void> =>
      recordsRunStore({ store: name, shouldCreateCollections: true }).open(),
    ),
  );
});

describe('the records run store', () => {
  test('[flow-t248] a second insert of a run id is RunChangedError and leaves the first run', async () => {
    const { store } = await memoryStore();
    const first = shopRun('r-20', { waits: [paidWait('o-20')] });
    await store.insert(first);
    const again = await testTool.rejectionOf(store.insert(shopRun('r-20', { steps: 9 })));
    assert.ok(again instanceof RunChangedError);
    testMatch.same(await store.find('r-20'), first);
  });

  test('[flow-t249] keeps two collections in the namespace flow and plans them with their indexes', async () => {
    const { store, entity } = await memoryStore();
    assert.equal(store.name, `records:${entity.name}`);
    assert.equal(recordsRunStore().name, 'records:main');
    testMatch.same(
      [store.runs.table, store.signals.table],
      ['leyyo_flow_runs', 'leyyo_flow_run_signals'],
    );
    testMatch.same(await store.planSchema(), [
      'collection leyyo_flow_runs, index ix_leyyo_flow_runs_stale (status, leaseMs)',
      'collection leyyo_flow_run_signals, index ix_leyyo_flow_run_signals_signal (signal, runId), ' +
        'index ix_leyyo_flow_run_signals_run (runId)',
    ]);
  });

  test('[flow-t251] the engine runs on records: a signal finds the waiting run, its signal goes when it ends, a dead driver is taken over', async () => {
    const { store } = await memoryStore();
    flowEngine.use({ runs: store });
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
    const run = await flowEngine.start(awaitPayment, { input: { orderId: 'o-30' } });
    testMatch.like(await store.runs.get(run.id), { value: { status: 'waiting' } });
    assert.equal((await store.signals.find({ limit: 10 })).length, 1);
    assert.equal(await flowEngine.signal('order-paid', 'o-30', { amount: 90 }), 1);
    testMatch.like(await flowEngine.find(run.id), { status: 'completed' });
    assert.deepEqual(visited, ['placed', 'ship']);
    assert.deepEqual(await store.signals.find({ limit: 10 }), []);
    // A driver died in a step: its lease ran out, and recover takes the run over.
    const second = await flowEngine.start(awaitPayment, { input: { orderId: 'o-31' } });
    const waiting = await store.find(second.id);
    assert.ok(waiting !== undefined);
    await store.update({
      ...waiting,
      status: 'running',
      waits: [],
      queue: [{ node: 'ship', from: 'paid' }],
      owner: 'dead-pod',
      leaseUntil: new Date(Date.now() - 1000).toISOString(),
    });
    assert.equal(await flowEngine.recover(), 1);
    testMatch.like(await flowEngine.find(second.id), { status: 'completed' });
    assert.deepEqual(visited, ['placed', 'ship', 'placed', 'ship']);
  });

  test('[flow-t256] the start opens the run store: in production a missing collection stops it, in development and test it is made', async () => {
    const entity = MemoryEntityStore.create('flow-strict').strictSchema(true).attach();
    await entity.connect();
    const store = recordsRunStore({ store: 'flow-strict' });
    flowEngine.use({ runs: store });
    try {
      // Staging and production: the collections wait for leyyo run core.schema.
      config.$testSet(SchemaConfig, { onStart: false });
      const stopped = testTool.lifecycle([FlowEngineHost] as never[]);
      assert.equal(
        await testTool.rejectionCodeOf(stopped.start()),
        'leyyo.entity.records.missing-collection',
      );
      assert.equal((await store.runs.collection.inspect())?.hasCollection, false);
      // Development and test (the default of a test run): the start makes them, then checks them.
      config.$testSet(SchemaConfig, {});
      const started = testTool.lifecycle([FlowEngineHost] as never[]);
      await started.start();
      const runs = await store.runs.collection.inspect();
      assert.equal(runs?.hasCollection, true);
      assert.ok(runs.indexes.includes('ix_leyyo_flow_runs_stale'));
      const signals = await store.signals.collection.inspect();
      assert.ok(signals?.indexes.includes('ix_leyyo_flow_run_signals_signal'));
      await started.stop();
    } finally {
      config.$testSet(SchemaConfig, {});
    }
  });

  test('[flow-t261] the signals of a run are written before the run, so a signal never misses it', async () => {
    const { store } = await memoryStore();
    const signalsSeen: number[] = [];
    const seeSignals = async (): Promise<void> => {
      signalsSeen.push((await store.signals.find({ limit: 10 })).length);
    };
    const insert = store.runs.insertIfAbsent.bind(store.runs);
    vi.spyOn(store.runs, 'insertIfAbsent').mockImplementation(async (...args) => {
      await seeSignals();
      return insert(...args);
    });
    const update = store.runs.update.bind(store.runs);
    vi.spyOn(store.runs, 'update').mockImplementation(async (...args) => {
      await seeSignals();
      return update(...args);
    });
    await store.insert(shopRun('r-40', { waits: [paidWait('o-40')] }));
    const first = await store.find('r-40');
    assert.ok(first !== undefined);
    await store.update({ ...first, waits: [paidWait('o-40'), paidWait('o-41')] });
    assert.deepEqual(signalsSeen, [1, 2]);
    assert.deepEqual(
      (await store.findWaiting({ name: 'order-paid', key: 'o-41' })).map((r) => r.id),
      ['r-40'],
    );
  });

  test('[flow-t262] the old collection of 0.x is never read or dropped; its runs simply never go on', async () => {
    const entity = MemoryEntityStore.create('flow-old').attach();
    await entity.connect();
    const old = {
      value: { id: 'r-old', status: 'waiting', signals: ['order-paid:o-50'] },
      cas: '1',
    };
    entity.docs('flow_runs').set('r-old', old);
    const store = recordsRunStore({ store: 'flow-old' });
    await store.applySchema();
    await store.open();
    flowEngine.use({ runs: store });
    flowConnectors.attach({
      fqn: FQN.of('Note'),
      version: 1,
      kind: 'action',
      sideEffects: false,
      execute: () => ({}),
    });
    // Neither a signal nor a wake finds the old run, and nothing fails.
    assert.equal(await flowEngine.signal('order-paid', 'o-50'), 0);
    assert.equal(await flowEngine.wake('r-old'), undefined);
    assert.equal(await flowEngine.find('r-old'), undefined);
    const run = await flowEngine.start(awaitPayment, { input: { orderId: 'o-51' } });
    assert.equal(await flowEngine.signal('order-paid', 'o-51'), 1);
    testMatch.like(await flowEngine.find(run.id), { status: 'completed' });
    assert.deepEqual([...entity.docs('flow_runs').entries()], [['r-old', old]]);
  });
});
