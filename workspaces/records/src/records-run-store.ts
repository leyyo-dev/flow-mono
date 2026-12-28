import { createHash } from 'node:crypto';
import { ConflictError, logger } from '@leyyo/core';
import {
  RecordCollection,
  storeMatcher,
  type StoreAfter,
  type StoreCondition,
  type StoreValue,
  type SystemRecord,
} from '@leyyo/record';
import {
  RunChangedError,
  runWaits,
  type FlowRun,
  type KeptSignal,
  type RunStatus,
  type RunStore,
} from '@leyyo/flow-engine';
import { FQN } from './leyyo/namespace.ts';

/** The namespace of the collections: the tables are `{prefix}flow_runs`, ... */
export const FLOW_RECORDS_NAMESPACE = 'flow';

/** Options of the records run store (`FlowRunRecords.configure`). */
export interface RecordsRunStoreOptions {
  /** The record store the records live in, by name; `main` when left out. */
  readonly store?: string;
  /**
   * Creates the collections and their indexes at `open` unless they exist (`applySchema`);
   * `false` by default: the schema step `records.flow.{store}` of `@leyyo/core` makes them
   * (`leyyo run core.schema`), and in development and test the start does
   * (`schemaSteps.isOnStart`). Pods that open together may all create them; an object another pod
   * made meanwhile counts as made.
   */
  readonly shouldCreateCollections?: boolean;
}

/**
 * The runs of the flow engine on the system records of `@leyyo/record`: the collections
 * `flow.runs`, `flow.run_signals` and `flow.early_signals` (`leyyo_flow_runs`, ...) on any record
 * store.
 */
export interface RecordsRunStore extends RunStore {
  /** The name of the store: `records:{store}`. */
  readonly name: string;
  /** The collection of the runs, one record per run id. */
  readonly runs: RecordCollection;
  /** The collection of the signals the runs wait for (`findWaiting`), one record per pair. */
  readonly signals: RecordCollection;
  /** The collection of the signals that came before a run waited for them, one record per id. */
  readonly earlySignals: RecordCollection;
  /**
   * Finds the record store; with `shouldCreateCollections`, creates the collections first. Then
   * `start()` of each collection makes it where `schemaSteps.isOnStart()` of `@leyyo/core` says so
   * (development and test) and checks that it and its indexes exist, so in staging and production
   * the start stops until `leyyo run core.schema` made them. `FlowEngineHost` of
   * `@leyyo/flow-engine` calls it at the start; the first call of any other method finds the store
   * too, without the check.
   * @throws {DeveloperError} `leyyo.record.missing-collection`,
   * `leyyo.record.store.not-found`.
   */
  open(): Promise<void>;
  /** What the schema step makes: the three collections and their indexes. */
  planSchema(): Promise<readonly string[]>;
  /**
   * Creates the collections and their indexes unless they exist (`ensure()` of the record layer),
   * never on every connect; the step `records.flow.{store}` of `leyyo run core.schema` does the
   * same.
   */
  applySchema(): Promise<void>;
}

/**
 * The indexes of the runs: the stale ones (`running` with the lease, in milliseconds, before a
 * time) and the due ones (`waiting` with their earliest wait, in milliseconds, up).
 */
const RUN_INDEXES = [
  { name: 'stale', fields: ['status', 'leaseMs'] },
  { name: 'due', fields: ['status', 'dueMs'] },
] as const;
/** The indexes of the signals: the runs of a signal, the signals of a run. */
const SIGNAL_INDEXES = [
  { name: 'signal', fields: ['signal', 'runId'] },
  { name: 'run', fields: ['runId'] },
] as const;

/** The index of the kept signals: those kept before a time. */
const EARLY_INDEXES = [{ name: 'kept', fields: ['keptMs'] }] as const;

/** A run in one of these never waits again: its signals are removed. */
const ENDED: ReadonlySet<RunStatus> = new Set<RunStatus>(['completed', 'failed', 'cancelled']);
/** How often a write that met another write of the database (not of the run) is tried. */
const TRIES = 5;
/** How many records a query reads at once. */
const PAGE = 500;
/** The due time of a waiting run no time ends: it tells it from a run written before 2.0.15. */
const NEVER_MS = Number.MAX_SAFE_INTEGER;

/** How often a process looks for waiting runs without a due time (`_addDueTimes`). */
const DUE_TIMES_EVERY_MS = 10 * 60_000;

const log = logger.named(FQN.of('RecordsRunStore'));

/** A signal as one text, `[name, key]` in JSON: what a signal record and its index keep. */
const signalOf = (signal: { readonly name: string; readonly key: string }): string =>
  JSON.stringify([signal.name, signal.key]);

/** The signals the waits of a run wait for, each once. */
const signalsOf = (run: FlowRun): string[] => [
  ...new Set(run.waits.flatMap((w) => (w.signal === undefined ? [] : [signalOf(w.signal)]))),
];

/** The key of a signal of a run: short and of one form whatever the signal is. */
const signalKey = (runId: string, signal: string): string =>
  createHash('sha256').update(`${runId}\n${signal}`).digest('hex');

/**
 * A run as a record: the run as the engine writes it (its `revision` too, the engine's counter),
 * without `undefined` fields, with `leaseMs`, the end of its lease in milliseconds, for the
 * query of the stale runs, and `dueMs`, the time of its earliest wait, for the due ones.
 */
const runBody = (run: FlowRun): StoreValue => {
  const body = JSON.parse(JSON.stringify(run)) as StoreValue;
  if (run.leaseUntil !== undefined) {
    body['leaseMs'] = Date.parse(run.leaseUntil);
  }
  if (run.status === 'waiting') {
    const at = runWaits.dueAt(run);
    body['dueMs'] = at === undefined ? NEVER_MS : Date.parse(at);
  }
  return body;
};

/** The run of a record, without the fields of the queries. */
const runOf = (value: StoreValue): FlowRun => {
  const copy: StoreValue = { ...value };
  delete copy['leaseMs'];
  delete copy['dueMs'];
  return copy as unknown as FlowRun;
};

/**
 * Every write of a run is a write at the revision of the record read (compare-and-set) after its
 * own counter (`FlowRun.revision`) was found unchanged, so of two pods one wins and the other gets
 * `RunChangedError`; the lease of a run (`owner`, `leaseUntil`) is written the same way, in the
 * run's own record. A signal a run waits for is written into the collection of the signals before
 * the run, so `findWaiting` never misses a run, and removed when the run ends.
 */
class RecordsRunStoreImpl implements RecordsRunStore {
  readonly name: string;
  readonly runs: RecordCollection;
  readonly signals: RecordCollection;
  readonly earlySignals: RecordCollection;
  private readonly _shouldCreateCollections: boolean;
  /** When the waiting runs without a due time were looked for last, in milliseconds. */
  private _dueTimesMs = 0;

  constructor(options: RecordsRunStoreOptions) {
    const store = options.store ?? 'main';
    this.name = `records:${store}`;
    this._shouldCreateCollections = options.shouldCreateCollections ?? false;
    const base = { namespace: FLOW_RECORDS_NAMESPACE, store };
    this.runs = RecordCollection.define({ ...base, name: 'runs', indexes: RUN_INDEXES });
    this.signals = RecordCollection.define({
      ...base,
      name: 'run_signals',
      indexes: SIGNAL_INDEXES,
    });
    this.earlySignals = RecordCollection.define({
      ...base,
      name: 'early_signals',
      indexes: EARLY_INDEXES,
    });
  }

  async open(): Promise<void> {
    // The schema first: the start checks that the collections and their indexes exist.
    if (this._shouldCreateCollections) {
      await this.applySchema();
    }
    await this.runs.start();
    await this.signals.start();
    await this.earlySignals.start();
  }

  planSchema(): Promise<readonly string[]> {
    const plan = (
      records: RecordCollection,
      indexes: readonly { readonly name: string; readonly fields: readonly string[] }[],
    ): string =>
      [
        `collection ${records.table}`,
        ...indexes.map((i) => `index ix_${records.table}_${i.name} (${i.fields.join(', ')})`),
      ].join(', ');
    return Promise.resolve([
      plan(this.runs, RUN_INDEXES),
      plan(this.signals, SIGNAL_INDEXES),
      plan(this.earlySignals, EARLY_INDEXES),
    ]);
  }

  /** Runs `ensure` of each collection; the record layer runs it again after a race of pods. */
  async applySchema(): Promise<void> {
    for (const records of [this.runs, this.signals, this.earlySignals]) {
      await records.ensure();
    }
  }

  /**
   * Writes the signals of its waits, then the run.
   * @throws {RunChangedError} when a run of the id is there: another start of it came first (a
   * `FlowCall` tried again on two pods).
   */
  async insert(run: FlowRun): Promise<void> {
    await this._writeSignals(run);
    const inserted = await this.runs.insertIfAbsent(run.id, runBody(run));
    if (!inserted.isInserted) {
      throw new RunChangedError({ id: run.id, revision: run.revision });
    }
  }

  async find(id: string): Promise<FlowRun | undefined> {
    const found = await this.runs.get(id);
    return found === undefined ? undefined : runOf(found.value);
  }

  /**
   * Writes the signals of the run's waits, then the run at the revision of the record read when
   * its counter is still `run.revision`; the stored copy gets the next one. A write that met
   * another write of the database is tried again while the counter stays the same. When the run
   * ended, its signals are removed.
   * @throws {RunChangedError} when another write came first, or the run is gone.
   */
  async update(run: FlowRun): Promise<FlowRun> {
    await this._writeSignals(run);
    const next: FlowRun = { ...run, revision: run.revision + 1 };
    for (let attempt = 1; ; attempt++) {
      const found = await this.runs.get(run.id);
      if (found === undefined || runOf(found.value).revision !== run.revision) {
        throw new RunChangedError({ id: run.id, revision: run.revision });
      }
      try {
        await this.runs.update(run.id, runBody(next), found.revision);
        break;
      } catch (e) {
        if (!(e instanceof ConflictError) || attempt >= TRIES) {
          throw e;
        }
      }
    }
    if (ENDED.has(next.status)) {
      await this._removeSignals(next.id);
    }
    return next;
  }

  /**
   * The runs with a node waiting for the signal: the signal's records, a page at a time, and the
   * run of each, still `waiting` or `running` with a wait for it. The signals of a run that ended
   * meanwhile are removed; a signal whose run does not wait for it (any more, or not yet) is left.
   */
  async findWaiting(signal: { readonly name: string; readonly key: string }): Promise<FlowRun[]> {
    const text = signalOf(signal);
    const where: StoreCondition[] = [{ path: 'signal', op: 'eq', values: [text] }];
    const ids = await this._all(this.signals, where, 'runId', (r) => r.value['runId'] as string);
    const runs: FlowRun[] = [];
    for (const id of ids) {
      const run = await this.find(id);
      if (run === undefined) {
        continue;
      }
      if (ENDED.has(run.status)) {
        await this._removeSignals(run.id);
      } else if (signalsOf(run).includes(text)) {
        runs.push(run);
      }
    }
    return runs;
  }

  findStale(now: string): Promise<FlowRun[]> {
    return this._all(
      this.runs,
      [
        { path: 'status', op: 'eq', values: ['running'] },
        { path: 'leaseMs', op: 'lt', values: [Date.parse(now)] },
      ],
      'leaseMs',
      (r) => runOf(r.value),
    );
  }

  /** The waiting runs whose earliest wait is up at `now`. */
  async findDue(now: string): Promise<FlowRun[]> {
    await this._addDueTimes();
    return this._all(
      this.runs,
      [
        { path: 'status', op: 'eq', values: ['waiting'] },
        { path: 'dueMs', op: 'lte', values: [Date.parse(now)] },
      ],
      'dueMs',
      (r) => runOf(r.value),
    );
  }

  /** Keeps the signal; one another pod writes at the same moment is written over. */
  async keepSignal(signal: KeptSignal): Promise<void> {
    const body = JSON.parse(
      JSON.stringify({ ...signal, keptMs: Date.parse(signal.keptAt) }),
    ) as StoreValue;
    for (let attempt = 1; ; attempt++) {
      try {
        const kept = await this.earlySignals.insertIfAbsent(signal.id, body);
        if (kept.isInserted) {
          return;
        }
        const found = await this.earlySignals.get(signal.id);
        if (found !== undefined) {
          await this.earlySignals.update(signal.id, body, found.revision);
          return;
        }
      } catch (e) {
        if (!(e instanceof ConflictError) || attempt >= TRIES) {
          throw e;
        }
      }
    }
  }

  async findSignal(id: string): Promise<KeptSignal | undefined> {
    const found = await this.earlySignals.get(id);
    return found === undefined
      ? undefined
      : {
          id,
          output: found.value['output'] ?? null,
          keptAt: found.value['keptAt'] as string,
        };
  }

  /** Removes the record at the revision it was read at, so of two pods one takes the signal. */
  async dropSignal(id: string): Promise<boolean> {
    const found = await this.earlySignals.get(id);
    return found !== undefined && this._remove(this.earlySignals, found);
  }

  async dropSignals(before: string): Promise<void> {
    const found = await this._all(
      this.earlySignals,
      [{ path: 'keptMs', op: 'lt', values: [Date.parse(before)] }],
      'keptMs',
      (r) => r,
    );
    for (const record of found) {
      await this._remove(this.earlySignals, record);
    }
  }

  /** Removes a record; `false` when another write changed or removed it first. */
  private async _remove(records: RecordCollection, record: SystemRecord): Promise<boolean> {
    try {
      await records.remove(record.key, record.revision);
      return true;
    } catch (e) {
      if (!(e instanceof ConflictError)) {
        throw e;
      }
      return false;
    }
  }

  /**
   * Gives the waiting runs an earlier version wrote their due time. Looked for again every ten
   * minutes: during a rolling deploy the old pods still park runs.
   */
  private async _addDueTimes(): Promise<void> {
    const nowMs = Date.now();
    if (nowMs - this._dueTimesMs < DUE_TIMES_EVERY_MS) {
      return;
    }
    const where: StoreCondition[] = [
      { path: 'status', op: 'eq', values: ['waiting'] },
      { path: 'dueMs', op: 'undefined' },
    ];
    // A record written leaves the set, so the first page is always the next one.
    for (;;) {
      const page = await this.runs.find({ where, limit: PAGE });
      for (const record of page) {
        try {
          await this.runs.update(record.key, runBody(runOf(record.value)), record.revision);
        } catch (e) {
          // Written meanwhile: that write gave it the time.
          if (!(e instanceof ConflictError)) {
            throw e;
          }
        }
      }
      if (page.length < PAGE) {
        break;
      }
    }
    this._dueTimesMs = nowMs;
  }

  /**
   * Every record that matches, a page at a time, each once. A page goes on after the place of the
   * last record read (`after` of the record layer: its order value, then its key), never at an
   * offset of the whole set, so a record that leaves the set while the loop reads (another pod
   * renews a lease, takes a run over or removes a signal) pulls no later record past the loop,
   * however many records share one order value. A record whose order value another pod raised
   * meanwhile may come again behind the place; it is read once, by its key.
   */
  private async _all<T>(
    records: RecordCollection,
    where: readonly StoreCondition[],
    order: string,
    map: (found: SystemRecord) => T,
  ): Promise<T[]> {
    const orderBy = [{ path: order, direction: 'asc' }] as const;
    const items: T[] = [];
    const keys = new Set<string>();
    let after: StoreAfter | undefined;
    for (;;) {
      const page = await records.find({
        where,
        orderBy,
        limit: PAGE,
        ...(after === undefined ? {} : { after }),
      });
      for (const record of page) {
        if (!keys.has(record.key)) {
          keys.add(record.key);
          items.push(map(record));
        }
      }
      const last = page.at(-1);
      if (last === undefined || page.length < PAGE) {
        return items;
      }
      after = storeMatcher.position(last, orderBy);
    }
  }

  /** Writes a record per signal the run's waits wait for; one that is there stays. */
  private async _writeSignals(run: FlowRun): Promise<void> {
    for (const signal of signalsOf(run)) {
      await this.signals.insertIfAbsent(signalKey(run.id, signal), { signal, runId: run.id });
    }
  }

  /** Removes the signals of a run; one another write changed or removed meanwhile is left. */
  private async _removeSignals(runId: string): Promise<void> {
    const found = await this._all(
      this.signals,
      [{ path: 'runId', op: 'eq', values: [runId] }],
      'runId',
      (r) => r,
    );
    for (const record of found) {
      if (!(await this._remove(this.signals, record))) {
        log.debug('a signal of an ended run changed meanwhile and is left', {
          key: record.key,
          runId,
        });
      }
    }
  }
}

/**
 * A new store of the engine's runs on the system records of a record store; `FlowRunRecords`
 * attaches it.
 * @internal
 * @throws {DeveloperError} `leyyo.record.invalid-name` for a configured table prefix that
 * makes a name too long (at the first use).
 */
export function recordsRunStore(options: RecordsRunStoreOptions = {}): RecordsRunStore {
  return new RecordsRunStoreImpl(options);
}
