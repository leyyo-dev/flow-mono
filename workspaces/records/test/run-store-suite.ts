import { test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  RunChangedError,
  type FlowRun,
  type KeptSignal,
  type RunStore,
  type WaitEntry,
} from '@leyyo/flow-engine';
import {
  FlowRunRecords,
  type FlowRunRecordsOptions,
  type RecordsRunStore,
} from '@leyyo/flow-records';

// The runs of the web shop of Velo: an order waits for its bank transfer, a label is printed by a
// pod that may die. The contract every run store keeps, on the store `open` gives (emptied).

let attached = 0;

/**
 * A records run store made by its setup (`FlowRunRecords`), attached under `name` or a name of its
 * own, so the tests of a file never take a name twice.
 */
export function recordsRunStore(options: FlowRunRecordsOptions, name?: string): RecordsRunStore {
  attached++;
  const setup = FlowRunRecords.create(name ?? `records-${String(attached)}`);
  return setup.configure(options).attach();
}

/** A run of the shop, `waiting` at revision 1 unless told otherwise. */
export const shopRun = (id: string, changes: Partial<FlowRun> = {}): FlowRun => ({
  id,
  flow: 'velo.shop.AwaitPayment@1',
  status: 'waiting',
  input: { orderId: id, lines: [{ sku: 'bell', quantity: 2 }] },
  ctx: { user: 'mina', language: 'tr' },
  settings: {},
  outputs: { placed: { at: '2026-12-02T10:00:00.000Z' } },
  queue: [],
  waits: [],
  states: {},
  visits: { placed: 1, paid: 1 },
  steps: 2,
  startedAt: '2026-12-02T10:00:00.000Z',
  revision: 1,
  ...changes,
});

/** A wait of the node `paid` for the signal `order-paid` of a key. */
export const paidWait = (key: string): WaitEntry => ({
  node: 'paid',
  from: 'placed',
  until: '2026-12-05T10:00:00.000Z',
  signal: { name: 'order-paid', key },
  onTime: 'timeout',
  onSignal: 'default',
});

/** The ids of runs, sorted. */
const idsOf = (runs: readonly FlowRun[]): string[] => runs.map((r) => r.id).sort();

/** The shared tests of a run store, under `name`. */
export function runStoreSuite(name: string, open: () => Promise<RunStore>): void {
  writeTests(name, open);
  queryTests(name, open);
  dueTests(name, open);
  earlySignalTests(name, open);
}

/** The writes of a run store: insert, find, update by revision. */
function writeTests(name: string, open: () => Promise<RunStore>): void {
  test(`[flow-t243] on ${name}: a run is found as it was inserted, and a missing id is undefined`, async () => {
    const runs = await open();
    const run = shopRun('r-1', {
      waits: [paidWait('o-1')],
      isolation: { tenant: 'velo' },
      caller: { run: 'r-0', node: 'call', depth: 1, isWaiting: true },
    });
    await runs.insert(run);
    testMatch.same(await runs.find('r-1'), run);
    assert.equal(await runs.find('r-404'), undefined);
  });

  test(`[flow-t244] on ${name}: a write at the run's revision gives the next one; an old revision or a missing run is RunChangedError`, async () => {
    const runs = await open();
    await runs.insert(shopRun('r-2'));
    const leased = await runs.update(
      shopRun('r-2', {
        status: 'running',
        owner: 'pod-a',
        leaseUntil: '2026-12-02T10:01:00.000Z',
      }),
    );
    assert.equal(leased.revision, 2);
    testMatch.like(await runs.find('r-2'), { status: 'running', owner: 'pod-a', revision: 2 });
    // The lease let go: the fields are gone from the stored run, not left behind.
    const done = await runs.update(shopRun('r-2', { status: 'completed', revision: 2 }));
    assert.equal(done.revision, 3);
    const stored = await runs.find('r-2');
    assert.deepEqual(
      [stored?.owner, stored?.leaseUntil, stored?.revision],
      [undefined, undefined, 3],
    );
    const stale = await testTool.rejectionOf(runs.update(shopRun('r-2', { revision: 2 })));
    assert.ok(stale instanceof RunChangedError);
    const missing = await testTool.rejectionOf(runs.update(shopRun('r-405')));
    assert.ok(missing instanceof RunChangedError);
  });

  test(`[flow-t245] on ${name}: of two writes of one revision at once, one passes and the other is RunChangedError`, async () => {
    const runs = await open();
    await runs.insert(shopRun('r-3'));
    const outcomes = await Promise.allSettled(
      ['pod-a', 'pod-b'].map((owner) =>
        runs.update(
          shopRun('r-3', { status: 'running', owner, leaseUntil: '2026-12-02T10:01:00.000Z' }),
        ),
      ),
    );
    assert.deepEqual(outcomes.map((o) => o.status).sort(), ['fulfilled', 'rejected']);
    const lost = outcomes.find((o) => o.status === 'rejected');
    assert.ok(lost?.status === 'rejected' && lost.reason instanceof RunChangedError);
    assert.equal((await runs.find('r-3'))?.revision, 2);
  });
}

/** The queries of a run store: by a signal, the stale runs. */
function queryTests(name: string, open: () => Promise<RunStore>): void {
  test(`[flow-t246] on ${name}: a signal finds the running and waiting runs that wait for it, never ended runs, other keys or runs that moved on`, async () => {
    const runs = await open();
    await runs.insert(shopRun('r-4', { waits: [paidWait('o-4')] }));
    await runs.insert(shopRun('r-5', { status: 'running', waits: [paidWait('o-4')] }));
    await runs.insert(shopRun('r-6', { waits: [paidWait('o-6')] }));
    await runs.insert(shopRun('r-7', { waits: [paidWait('o-4')] }));
    await runs.insert(shopRun('r-8', { waits: [paidWait('o-4')] }));
    // r-7 was paid and shipped; r-8 timed out and goes on without the wait.
    await runs.update(shopRun('r-7', { status: 'completed', waits: [] }));
    await runs.update(shopRun('r-8', { status: 'running', waits: [] }));
    assert.deepEqual(idsOf(await runs.findWaiting({ name: 'order-paid', key: 'o-4' })), [
      'r-4',
      'r-5',
    ]);
    assert.deepEqual(idsOf(await runs.findWaiting({ name: 'order-paid', key: 'o-6' })), ['r-6']);
    assert.deepEqual(await runs.findWaiting({ name: 'order-shipped', key: 'o-4' }), []);
  });

  test(`[flow-t247] on ${name}: the stale runs are the running ones whose lease ended before the time`, async () => {
    const runs = await open();
    const lease = (leaseUntil: string): Partial<FlowRun> => ({
      status: 'running',
      owner: 'dead-pod',
      leaseUntil,
    });
    await runs.insert(shopRun('r-9', lease('2026-12-02T10:00:00.000Z')));
    await runs.insert(shopRun('r-10', lease('2026-12-02T10:04:59.999Z')));
    await runs.insert(shopRun('r-11', lease('2026-12-02T10:05:00.000Z')));
    await runs.insert(shopRun('r-12', lease('2026-12-02T11:00:00.000Z')));
    // Waiting with a lease left, and running without one: neither has a driver to lose.
    await runs.insert(shopRun('r-13', { leaseUntil: '2026-12-02T09:00:00.000Z' }));
    await runs.insert(shopRun('r-14', { status: 'running' }));
    assert.deepEqual(idsOf(await runs.findStale('2026-12-02T10:05:00.000Z')), ['r-10', 'r-9']);
  });

  test(`[flow-t325] on ${name}: a run a stopping process let go has no owner and is stale at once`, async () => {
    const runs = await open();
    const held = { status: 'running', owner: 'pod-a', leaseUntil: '2026-12-02T10:01:00.000Z' };
    await runs.insert(shopRun('r-15', held as Partial<FlowRun>));
    await runs.update(
      shopRun('r-15', { status: 'running', leaseUntil: new Date(0).toISOString() }),
    );
    const [found, ...others] = await runs.findStale('2026-12-02T10:00:00.000Z');
    assert.deepEqual(
      [found?.id, found?.owner, found?.leaseUntil, others],
      ['r-15', undefined, '1970-01-01T00:00:00.000Z', []],
    );
  });
}

/** The query of the runs whose time is up. */
function dueTests(name: string, open: () => Promise<RunStore>): void {
  test(`[flow-t377] on ${name}: the due runs are the waiting ones whose earliest wait is up`, async () => {
    const runs = await open();
    const waits = (key: string, until: string): WaitEntry[] => [
      { ...paidWait(key), until: '2027-01-01T00:00:00.000Z' },
      { ...paidWait(`${key}-b`), until },
    ];
    await runs.insert(shopRun('r-16', { waits: waits('o-16', '2026-12-05T10:00:00.000Z') }));
    await runs.insert(shopRun('r-17', { waits: waits('o-17', '2026-12-05T10:00:00.001Z') }));
    // Running, or waiting for a signal alone: no time to be late for.
    const running = {
      status: 'running',
      waits: waits('o-18', '2026-12-05T09:00:00.000Z'),
    } as const;
    await runs.insert(shopRun('r-18', running));
    const signalOnly = { ...paidWait('o-19') } as { until?: string } & WaitEntry;
    Reflect.deleteProperty(signalOnly, 'until');
    await runs.insert(shopRun('r-19', { waits: [signalOnly] }));
    const due = await runs.findDue('2026-12-05T10:00:00.000Z');
    assert.deepEqual(idsOf(due), ['r-16']);
    testMatch.same(due[0], await runs.find('r-16'));
    // Ended: nothing is due any more.
    await runs.update(shopRun('r-16', { status: 'completed', waits: [] }));
    assert.deepEqual(await runs.findDue('2026-12-05T10:00:00.000Z'), []);
  });
}

/** The signals that came before their wait. */
function earlySignalTests(name: string, open: () => Promise<RunStore>): void {
  test(`[flow-t393] on ${name}: an early signal is kept by its id, replaced by a later one, and taken by one of two`, async () => {
    const runs = await open();
    const kept = (id: string, second: number, output: unknown): KeptSignal => ({
      id,
      output,
      keptAt: `2026-12-02T10:00:0${String(second)}.000Z`,
    });
    await runs.keepSignal(kept('s-1', 1, { iban: 'x' }));
    await runs.keepSignal(kept('s-1', 5, null));
    testMatch.same(await runs.findSignal('s-1'), kept('s-1', 5, null));
    await runs.keepSignal(kept('s-2', 1, { lines: [1, 'two'] }));
    testMatch.same(await runs.findSignal('s-2'), kept('s-2', 1, { lines: [1, 'two'] }));
    await Promise.all([runs.keepSignal(kept('s-3', 5, 'a')), runs.keepSignal(kept('s-3', 5, 'b'))]);
    await runs.dropSignals('2026-12-02T10:00:05.000Z');
    assert.equal(await runs.findSignal('s-2'), undefined);
    const taken = await Promise.all([runs.dropSignal('s-1'), runs.dropSignal('s-1')]);
    assert.deepEqual(taken.sort(), [false, true]);
    assert.ok((await runs.findSignal('s-3')) !== undefined);
    assert.equal(await runs.findSignal('s-1'), undefined);
  });
}
