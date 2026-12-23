import { createHash } from 'node:crypto';
import { ConflictError, logger } from '@leyyo/core';
import {
  RECORD_MAX_LIMIT,
  RecordCollection,
  type StoreCondition,
  type StoreValue,
  type SystemRecord,
} from '@leyyo/record';
import { RunChangedError, type FlowRun, type RunStatus, type RunStore } from '@leyyo/flow-engine';

/** The namespace of the collections: the tables are `{prefix}flow_runs` and `_run_signals`. */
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
 * `flow.runs` and `flow.run_signals` (`leyyo_flow_runs`, `leyyo_flow_run_signals`) on any entity
 * store.
 */
export interface RecordsRunStore extends RunStore {
  /** The name of the store: `records:{store}`. */
  readonly name: string;
  /** The collection of the runs, one record per run id. */
  readonly runs: RecordCollection;
  /** The collection of the signals the runs wait for (`findWaiting`), one record per pair. */
  readonly signals: RecordCollection;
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
  /** What the schema step makes: the two collections and their indexes. */
  planSchema(): Promise<readonly string[]>;
  /**
   * Creates the collections and their indexes unless they exist (`ensure()` of the record layer),
   * never on every connect; the step `records.flow.{store}` of `leyyo run core.schema` does the
   * same.
   */
  applySchema(): Promise<void>;
}

/** The index of the stale runs: `running` with the lease (in milliseconds) before a time. */
const RUN_INDEXES = [{ name: 'stale', fields: ['status', 'leaseMs'] }] as const;
/** The indexes of the signals: the runs of a signal, the signals of a run. */
const SIGNAL_INDEXES = [
  { name: 'signal', fields: ['signal', 'runId'] },
  { name: 'run', fields: ['runId'] },
] as const;

/** A run in one of these never waits again: its signals are removed. */
const ENDED: ReadonlySet<RunStatus> = new Set<RunStatus>(['completed', 'failed', 'cancelled']);
/** How often a write that met another write of the database (not of the run) is tried. */
const TRIES = 5;
/** How many records a query reads at once. */
const PAGE = 500;

const log = logger.named('leyyo.flow.records.RecordsRunStore');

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
 * query of the stale runs.
 */
const runBody = (run: FlowRun): StoreValue => {
  const body = JSON.parse(JSON.stringify(run)) as StoreValue;
  if (run.leaseUntil !== undefined) {
    body['leaseMs'] = Date.parse(run.leaseUntil);
  }
  return body;
};

/** The run of a record, without the field of the query. */
const runOf = (value: StoreValue): FlowRun => {
  const copy: StoreValue = { ...value };
  delete copy['leaseMs'];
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
  private readonly _shouldCreateCollections: boolean;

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
  }

  async open(): Promise<void> {
    // The schema first: the start checks that the collections and their indexes exist.
    if (this._shouldCreateCollections) {
      await this.applySchema();
    }
    await this.runs.start();
    await this.signals.start();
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
    return Promise.resolve([plan(this.runs, RUN_INDEXES), plan(this.signals, SIGNAL_INDEXES)]);
  }

  /** Runs `ensure` of each collection; the record layer runs it again after a race of pods. */
  async applySchema(): Promise<void> {
    for (const records of [this.runs, this.signals]) {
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

  /**
   * Every record that matches, a page at a time, each once. A page goes on after the last order
   * value read (a keyset: `order >= last`), never at an offset of the whole set, so a record that
   * leaves the set while the loop reads (another pod renews a lease, takes a run over or removes a
   * signal) pulls no later record past the loop. The record layer takes no condition on the key,
   * so the records that share the last value are read again and dropped by their keys; the page
   * grows by their count, and past the layer's biggest read (`RECORD_MAX_LIMIT`) the rest of them
   * is stepped over by an offset inside that one value. Only there the old gap is left: more than
   * `RECORD_MAX_LIMIT - PAGE` matching records with one order value, one of them leaving meanwhile.
   * The order field holds a text or a number in every record that matches.
   */
  private async _all<T>(
    records: RecordCollection,
    where: readonly StoreCondition[],
    order: string,
    map: (found: SystemRecord) => T,
  ): Promise<T[]> {
    const items: T[] = [];
    const keys = new Set<string>();
    let last: string | number | undefined;
    // How many of the records read hold the last order value: the next page starts with them.
    let ties = 0;
    for (;;) {
      const limit = Math.min(PAGE + ties, RECORD_MAX_LIMIT);
      const offset = PAGE + ties - limit;
      const page = await records.find({
        where: last === undefined ? where : [...where, { path: order, op: 'gte', values: [last] }],
        orderBy: [{ path: order, direction: 'asc' }],
        limit,
        ...(offset === 0 ? {} : { offset }),
      });
      const before = items.length;
      for (const record of page) {
        if (keys.has(record.key)) {
          continue;
        }
        keys.add(record.key);
        items.push(map(record));
        const value = record.value[order] as string | number;
        ties = value === last ? ties + 1 : 1;
        last = value;
      }
      if (page.length < limit) {
        return items;
      }
      if (items.length === before) {
        // A full page of records read before: some got a later order value meanwhile and stand
        // in the way. The next page reads past them, so the loop always ends.
        ties += PAGE;
      }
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
      try {
        await this.signals.remove(record.key, record.revision);
      } catch (e) {
        if (!(e instanceof ConflictError)) {
          throw e;
        }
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
