import { afterEach, beforeAll, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, defineNamespace, SchemaConfig } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { recordStores, type RecordStore, type StoreValue } from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';
import {
  FlowEngineHost,
  flowConnectors,
  flowEngine,
  flowRunStores,
  RunChangedError,
} from '@leyyo/flow-engine';
import { FlowRunRecords, type RecordsRunStore } from '@leyyo/flow-records';
import type { FlowRun } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';
import { paidWait, recordsRunStore, runStoreSuite, shopRun } from './run-store-suite.ts';
import { lateAttachTest } from './late-attach.ts';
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

  test('[flow-t378] a waiting run written before the due time was kept is found due too', async () => {
    const { store } = await memoryStore();
    for (const id of ['r-51', 'r-52']) {
      const run = shopRun(id, { waits: id === 'r-51' ? [paidWait('o-51')] : [] });
      // As 2.0.14 wrote it: the run alone.
      await store.runs.insertIfAbsent(id, JSON.parse(JSON.stringify(run)) as StoreValue);
    }
    assert.deepEqual(await store.findDue('2026-12-04T10:00:00.000Z'), []);
    const due = await store.findDue('2026-12-06T10:00:00.000Z');
    testMatch.same(due, [shopRun('r-51', { waits: [paidWait('o-51')] })]);
  });

  test('[flow-t405] a run an old pod parks during a deploy is found due by the pods that already run', async () => {
    const { store } = await memoryStore();
    const find = vi.spyOn(store.runs, 'find');
    try {
      assert.deepEqual(await store.findDue('2026-12-06T10:00:00.000Z'), []);
      const run = shopRun('r-53', { waits: [paidWait('o-53')] });
      // As 2.0.14 wrote it: the run alone.
      await store.runs.insertIfAbsent('r-53', JSON.parse(JSON.stringify(run)) as StoreValue);
      find.mockClear();
      assert.deepEqual(await store.findDue('2026-12-06T10:00:00.000Z'), []);
      // The look for such runs is no part of every round.
      assert.equal(find.mock.calls.length, 1);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10 * 60_000 });
      testMatch.same(await store.findDue('2026-12-06T10:00:00.000Z'), [run]);
    } finally {
      vi.useRealTimers();
      find.mockRestore();
    }
  });

  test('[flow-t249] keeps three collections in the namespace flow and plans them with their indexes', async () => {
    const { store, entity } = await memoryStore();
    assert.equal(store.name, `records:${entity.name}`);
    assert.equal(recordsRunStore({}).name, 'records:main');
    testMatch.same(
      [store.runs.table, store.signals.table, store.earlySignals.table],
      ['leyyo_flow_runs', 'leyyo_flow_run_signals', 'leyyo_flow_early_signals'],
    );
    testMatch.same(await store.planSchema(), [
      'collection leyyo_flow_runs, index ix_leyyo_flow_runs_stale (status, leaseMs), ' +
        'index ix_leyyo_flow_runs_due (status, dueMs)',
      'collection leyyo_flow_run_signals, index ix_leyyo_flow_run_signals_signal (signal, runId), ' +
        'index ix_leyyo_flow_run_signals_run (runId)',
      'collection leyyo_flow_early_signals, index ix_leyyo_flow_early_signals_kept (keptMs)',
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

  /** Runs `between` once, after page `at` of `records.find` was read (the first one unless given). */
  const afterFirstPage = (
    records: RecordsRunStore['runs'],
    between: () => Promise<void>,
    at = 1,
  ): { readonly limits: number[] } => {
    const find = records.find.bind(records);
    const limits: number[] = [];
    vi.spyOn(records, 'find').mockImplementation(async (query) => {
      const page = await find(query);
      limits.push(query.limit);
      if (limits.length === at) {
        await between();
      }
      return page;
    });
    return { limits };
  };
  /** A label run of a dead pod whose lease ended `index` milliseconds after ten. */
  const staleRun = (index: number, leaseMs = index): FlowRun =>
    shopRun(`r-${String(index).padStart(4, '0')}`, {
      status: 'running',
      owner: 'dead-pod',
      leaseUntil: new Date(Date.parse('2026-12-02T10:00:00.000Z') + leaseMs).toISOString(),
    });

  test('[flow-t287] a lease renewed between two pages of the stale runs skips no other stale run', async () => {
    const { store } = await memoryStore();
    for (let index = 0; index < 620; index++) {
      await store.insert(staleRun(index));
    }
    // Another pod renews the lease of a run of the first page while the second one is read.
    const { limits } = afterFirstPage(store.runs, async () => {
      await store.update({ ...staleRun(3), leaseUntil: '2026-12-03T10:00:00.000Z' });
    });
    const found = (await store.findStale('2026-12-02T11:00:00.000Z')).map((r) => r.id);
    assert.equal(limits.length, 2);
    assert.equal(new Set(found).size, found.length);
    const expected = Array.from({ length: 620 }, (_, index) => staleRun(index).id);
    assert.deepEqual([...found].sort(), expected);
  });

  test('[flow-t288] a run that ends between two pages of a signal hides no other waiting run', async () => {
    const { store } = await memoryStore();
    for (let index = 0; index < 620; index++) {
      await store.insert(
        shopRun(`r-${String(index).padStart(4, '0')}`, { waits: [paidWait('o-50')] }),
      );
    }
    // The wait of a run of the first page timed out on another pod: its signal is removed.
    afterFirstPage(store.signals, async () => {
      await store.update(shopRun('r-0003', { status: 'failed', waits: [] }));
    });
    const found = (await store.findWaiting({ name: 'order-paid', key: 'o-50' })).map((r) => r.id);
    const expected = Array.from(
      { length: 620 },
      (_, index) => `r-${String(index).padStart(4, '0')}`,
    );
    assert.deepEqual(
      [...found].sort(),
      expected.filter((id) => id !== 'r-0003'),
    );
  });

  test('[flow-t289] stale runs of one lease time, more of them than one read takes, are each found once while runs read before leave the set', async () => {
    const { store } = await memoryStore();
    // 1600 runs whose leases ended in one millisecond: their order is the record key alone.
    for (let index = 0; index < 1600; index++) {
      await store.insert(staleRun(index, 0));
    }
    // After the third page: 501 runs of the first two are gone (ended and removed elsewhere).
    afterFirstPage(
      store.runs,
      async () => {
        for (let index = 0; index <= 500; index++) {
          await store.runs.remove(staleRun(index).id);
        }
      },
      3,
    );
    const found = (await store.findStale('2026-12-02T11:00:00.000Z')).map((r) => r.id);
    assert.equal(new Set(found).size, found.length);
    const expected = Array.from({ length: 1600 }, (_, index) => staleRun(index).id);
    assert.deepEqual([...found].sort(), expected);
  });

  test('[flow-t319] a run let go at the drain is taken by the next pod at once and goes on with its next step', async () => {
    const { store } = await memoryStore('main');
    const gate = Promise.withResolvers<undefined>();
    flowConnectors.attach({
      fqn: FQN.of('Note'),
      version: 1,
      kind: 'action',
      sideEffects: false,
      execute: async ({ input }) => {
        visited.push((input as { text: string }).text);
        await gate.promise;
        return {};
      },
    });
    const host = new FlowEngineHost();
    const started = flowEngine.start(awaitPayment, { input: { orderId: 'o-60' } });
    await testTool.until(() => visited.length === 1);
    const draining = host.drain();
    gate.resolve(undefined);
    await draining;
    const { id } = await started;
    testMatch.like(await store.find(id), { status: 'running', steps: 1 });
    assert.equal((await store.find(id))?.owner, undefined);
    await host.open();
    try {
      assert.equal(await flowEngine.recover(), 1);
      testMatch.like(await store.find(id), { status: 'waiting', steps: 2 });
      assert.deepEqual(visited, ['placed']);
    } finally {
      host.close();
    }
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

lateAttachTest('memory', async () => {
  // Strict, so a collection nobody made fails as on a database.
  const store = MemoryRecordStore.create('flow-late').strictSchema(true).attach();
  await store.connect();
  return { store, dispose: () => store.close() };
});
