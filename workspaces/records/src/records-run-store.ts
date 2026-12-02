import { createHash } from 'node:crypto';
import { ConflictError, DeveloperError, logger } from '@leyyo/core';
import type { StoreRecord, StoreValue, StoreWhere } from '@leyyo/entity';
import { RecordCollection, type RecordInsert } from '@leyyo/entity-records';
import { RunChangedError, type FlowRun, type RunStatus, type RunStore } from '@leyyo/flow-engine';

/** The namespace of the collections: the tables are `{prefix}flow_runs` and `_run_signals`. */
export const FLOW_RECORDS_NAMESPACE = 'flow';

/** Options of `recordsRunStore`. */
export interface RecordsRunStoreOptions {
  /** The entity store the records live in, by name; `main` when left out. */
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
 * The runs of the flow engine on the system records of `@leyyo/entity-records`: the collections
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
   * Finds the entity store; with `shouldCreateCollections`, creates the collections first. Then
   * `start()` of each collection makes it where `schemaSteps.isOnStart()` of `@leyyo/core` says so
   * (development and test) and checks that it and its indexes exist, so in staging and production
   * the start stops until `leyyo run core.schema` made them. `FlowEngineHost` of
   * `@leyyo/flow-engine` calls it at the start; the first call of any other method finds the store
   * too, without the check.
   * @throws {DeveloperError} `leyyo.entity.records.missing-collection`,
   * `leyyo.entity.store.not-found`.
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
/** How often `applySchema` runs `ensure` in all, when another pod made an object meanwhile. */
const SCHEMA_TRIES = 3;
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

  /**
   * Pods that start together race for the same objects: on PostgreSQL `CREATE TABLE IF NOT EXISTS`
   * does not hold against a creation still running (the second fails on its catalog). So a failed
   * `ensure` runs again: the second finds the objects the other pod made; a failure that stays (a
   * missing permission) is thrown by the last try. A developer error is thrown at once.
   */
  async applySchema(): Promise<void> {
    for (const records of [this.runs, this.signals]) {
      for (let attempt = 1; ; attempt++) {
        try {
          await records.ensure();
          break;
        } catch (e) {
          if (e instanceof DeveloperError || attempt >= SCHEMA_TRIES) {
            throw e;
          }
        }
      }
    }
  }

  /**
   * Writes the signals of its waits, then the run.
   * @throws {RunChangedError} when a run of the id is there: another start of it came first (a
   * `FlowCall` tried again on two pods).
   */
  async insert(run: FlowRun): Promise<void> {
    await this._writeSignals(run);
    const inserted = await this._insert(this.runs, run.id, runBody(run));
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
    const where: StoreWhere[] = [{ path: 'signal', op: 'eq', values: [text] }];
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
   * Every record that matches, a page at a time. The record layer's `find` takes no offset
   * (todo entity-711 of leyyo/common-mono), so the pages read the entity store's collection
   * itself, on the same indexes.
   */
  private async _all<T>(
    records: RecordCollection,
    where: readonly StoreWhere[],
    order: string,
    map: (found: StoreRecord) => T,
  ): Promise<T[]> {
    const items: T[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await records.collection.find({
        where,
        orderBy: [{ path: order, direction: 'asc' }],
        limit: PAGE,
        offset,
        isConsistent: true,
      });
      items.push(...page.map((r) => map(r)));
      if (page.length < PAGE) {
        return items;
      }
    }
  }

  /** Writes a record per signal the run's waits wait for; one that is there stays. */
  private async _writeSignals(run: FlowRun): Promise<void> {
    for (const signal of signalsOf(run)) {
      await this._insert(this.signals, signalKey(run.id, signal), { signal, runId: run.id });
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
        // The entity store's record carries its revision as `cas`, as the layer's `revision`.
        await this.signals.remove(record.key, record.cas ?? '');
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

  /**
   * `insertIfAbsent`, tried again after a conflict of the database between two inserts of one key
   * (MySQL may stop one of them as a deadlock), up to `TRIES` times.
   * @throws {ConflictError} When the inserts kept meeting.
   */
  private async _insert(
    records: RecordCollection,
    key: string,
    value: StoreValue,
  ): Promise<RecordInsert> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await records.insertIfAbsent(key, value);
      } catch (e) {
        if (!(e instanceof ConflictError) || attempt >= TRIES) {
          throw e;
        }
      }
    }
  }
}

/**
 * A new store of the engine's runs on the system records of an entity store:
 * `flowEngine.use({ runs: recordsRunStore({ store: 'main' }) })`.
 * @throws {DeveloperError} `leyyo.entity.records.invalid-name` for a configured table prefix that
 * makes a name too long (at the first use).
 */
export function recordsRunStore(options: RecordsRunStoreOptions = {}): RecordsRunStore {
  return new RecordsRunStoreImpl(options);
}
