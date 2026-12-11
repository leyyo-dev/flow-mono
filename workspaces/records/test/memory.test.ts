import { afterEach, beforeAll, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, defineNamespace, SchemaConfig } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { recordStores, type RecordStore } from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';
import {
  FlowEngineHost,
  flowConnectors,
  flowEngine,
  flowRunStores,
  RunChangedError,
} from '@leyyo/flow-engine';
import { FlowRunRecords, type RecordsRunStore } from '@leyyo/flow-records';
import type { BlueprintJson } from '@leyyo/flow-types';
import { paidWait, recordsRunStore, runStoreSuite, shopRun } from './run-store-suite.ts';
import { schemaRaceTest } from './schema-race.ts';

let count = 0;

/** A connected memory record store of its own. */
async function memoryRecordStore(): Promise<RecordStore> {
  count++;
  const entity = MemoryRecordStore.create(`flow-${String(count)}`).attach();
  await entity.connect();
  return entity;
}

/** A records store, its schema made and opened, on a new memory record store. */
async function memoryStore(name?: string): Promise<{
  readonly store: RecordsRunStore;
  readonly entity: RecordStore;
}> {
  const entity = await memoryRecordStore();
  const store = recordsRunStore({ store: entity.name }, name);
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
  recordStores.$testReset();
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
});

runStoreSuite('memory (the engine)', () => {
  count++;
  return Promise.resolve(flowRunStores.attachMemory(`memory-${String(count)}`));
});
runStoreSuite('records on memory', async () => (await memoryStore()).store);

schemaRaceTest('memory', async () => {
  const name = (await memoryRecordStore()).name;
  return Promise.allSettled(
    [1, 2].map((): Promise<void> =>
      recordsRunStore({ store: name, shouldCreateCollections: true }).open(),
    ),
  );
});

describe('the setup', () => {
  test('[flow-t280] FlowRunRecords attaches the run store by name; configure is needed once', () => {
    const store = FlowRunRecords.create().configure({ store: 'orders' }).attach();
    assert.equal(flowRunStores.get(), store);
    assert.equal(store.name, 'records:orders');
    const audit = FlowRunRecords.create('audit').configure({}).attach();
    assert.equal(flowRunStores.get('audit'), audit);
    const twice = FlowRunRecords.create('twice').configure({});
    assert.throws(() => twice.configure({}), { code: 'leyyo.flow.records.configured' });
    assert.throws(() => FlowRunRecords.create('bare').attach(), {
      code: 'leyyo.flow.records.not-configured',
    });
    assert.throws(() => FlowRunRecords.create().configure({}).attach(), {
      code: 'leyyo.flow.engine.name-taken',
    });
  });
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
    assert.equal(recordsRunStore({}).name, 'records:main');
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
    const { store } = await memoryStore('main');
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
    const entity = MemoryRecordStore.create('flow-strict').strictSchema(true).attach();
    await entity.connect();
    const store = recordsRunStore({ store: 'flow-strict' }, 'main');
    try {
      // Staging and production: the collections wait for leyyo run core.schema.
      config.$testSet(SchemaConfig, { onStart: false });
      const stopped = testTool.lifecycle([FlowEngineHost] as never[]);
      assert.equal(
        await testTool.rejectionCodeOf(stopped.start()),
        'leyyo.record.missing-collection',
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
    const entity = MemoryRecordStore.create('flow-old').attach();
    await entity.connect();
    const old = {
      value: { id: 'r-old', status: 'waiting', signals: ['order-paid:o-50'] },
      cas: '1',
    };
    entity.docs('flow_runs').set('r-old', old);
    const store = recordsRunStore({ store: 'flow-old' }, 'main');
    await store.applySchema();
    await store.open();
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
