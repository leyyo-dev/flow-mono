import { Field } from '@leyyo/core';
import {
  Entity,
  Filterable,
  Sortable,
  Repo,
  repositories,
  RevisionConflictError,
  UniqueConflictError,
  type EntityDocument,
} from '@leyyo/entity';
import {
  RunChangedError,
  type BlueprintStore,
  type FlowRun,
  type RunStore,
} from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';
import { FQN } from './namespace.ts';

/** Where the engine's runs and blueprints are kept on entities. */
export interface EntityFlowStorage {
  /** The entity store, by name; `main` when missing. */
  readonly store?: string;
  /** The collection of the runs; `flow_runs` when missing. */
  readonly runs?: string;
  /** The collection of the blueprints; `flow_blueprints` when missing. */
  readonly blueprints?: string;
}

const PAGE = 100;

/** A run of the engine as an entity record: the run itself, and the fields its queries read. */
@Entity(FQN, { softDelete: false })
export class FlowRunRecord {
  @Field('leyyo.core.PlainText') id!: string;
  @Field('leyyo.core.PlainText') flow!: string;
  @Field('leyyo.core.PlainText') @Filterable() status!: string;
  /** Until when its owner holds it, for `findStale`. */
  @Field('string | undefined') @Filterable() leaseUntil?: string;
  /** The signals its waits wait for, `[name, key]` as JSON, for `findWaiting`. */
  @Field('string[]') @Filterable() signals!: string[];
  /** The run as the engine writes it. */
  @Field('unknown') run!: unknown;
}

/** A blueprint as an entity record, by its reference (`fqn@version`). */
@Entity(FQN, { softDelete: false })
export class FlowBlueprintRecord {
  @Field('leyyo.core.PlainText') id!: string;
  /**
   * `draft` (still changed), `published` (never changed again) or `archived` (its triggers stop;
   * a run started by hand still runs it).
   */
  @Field('leyyo.core.PlainText') @Filterable() status!: string;
  /** The FQN and version of the flow, for "the latest published" of a `FlowCall`. */
  @Field('leyyo.core.PlainText') @Filterable() fqn!: string;
  @Field('leyyo.core.Integer') @Filterable() @Sortable() version!: number;
  @Field('unknown') blueprint!: unknown;
  /** The samples of the simulations of the version (`flowBlueprints.saveSamples`). */
  @Field('unknown') samples?: unknown;
}

class RunRecordRepo extends Repo<FlowRunRecord> {
  constructor(storage: EntityFlowStorage) {
    super(FlowRunRecord, {
      ...(storage.store === undefined ? {} : { store: storage.store }),
      collection: storage.runs ?? 'flow_runs',
      ids: 'given',
      leyyoOwned: true,
    });
  }
}

class BlueprintRecordRepo extends Repo<FlowBlueprintRecord> {
  constructor(storage: EntityFlowStorage) {
    super(FlowBlueprintRecord, {
      ...(storage.store === undefined ? {} : { store: storage.store }),
      collection: storage.blueprints ?? 'flow_blueprints',
      ids: 'given',
      leyyoOwned: true,
    });
  }
}

/**
 * The runs of the engine on entities. A run is one record, written with the record's revision,
 * so two processes never both write a step: the later one gets `RunChangedError`.
 */
class EntityRunStore implements RunStore {
  constructor(private readonly _storage: EntityFlowStorage) {}

  async insert(run: FlowRun): Promise<void> {
    await this._repo().insert(this._record(run));
  }

  async find(id: string): Promise<FlowRun | undefined> {
    const doc = await this._repo().find(id);
    return doc === undefined ? undefined : this._runOf(doc);
  }

  async update(run: FlowRun): Promise<FlowRun> {
    const changes = this._without(this._record(run), 'id');
    try {
      const doc = await this._repo().update(run.id, changes, {
        revision: run.revision,
        ...(run.leaseUntil === undefined ? { unset: ['leaseUntil'] } : {}),
      });
      return this._runOf(doc);
    } catch (e) {
      if (e instanceof RevisionConflictError) {
        throw new RunChangedError({ id: run.id, revision: run.revision });
      }
      throw e;
    }
  }

  findWaiting(signal: { readonly name: string; readonly key: string }): Promise<FlowRun[]> {
    return this._all([
      { name: 'status', op: 'in', values: ['running', 'waiting'] },
      { name: 'signals', op: 'includes', values: [JSON.stringify([signal.name, signal.key])] },
    ]);
  }

  findStale(now: string): Promise<FlowRun[]> {
    return this._all([
      { name: 'status', op: 'eq', values: ['running'] },
      { name: 'leaseUntil', op: 'lt', values: [now] },
    ]);
  }

  /** Every record that matches, page by page. */
  private async _all(
    where: readonly { name: string; op: string; values: unknown[] }[],
  ): Promise<FlowRun[]> {
    const runs: FlowRun[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await this._repo().list({ where } as never, {
        limit: PAGE,
        offset,
        isConsistent: true,
      });
      runs.push(...page.items.map((doc) => this._runOf(doc)));
      if (page.items.length < PAGE) {
        return runs;
      }
    }
  }

  private _record(run: FlowRun): EntityDocument {
    const body = this._without(run as unknown as EntityDocument, 'revision');
    return {
      id: run.id,
      flow: run.flow,
      status: run.status,
      ...(run.leaseUntil === undefined ? {} : { leaseUntil: run.leaseUntil }),
      signals: run.waits.flatMap((w) =>
        w.signal === undefined ? [] : [JSON.stringify([w.signal.name, w.signal.key])],
      ),
      run: body,
    };
  }

  /** A copy of the object without one of its keys. */
  private _without(value: EntityDocument, key: string): EntityDocument {
    return Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
  }

  private _runOf(doc: EntityDocument): FlowRun {
    return { ...(doc['run'] as Omit<FlowRun, 'revision'>), revision: doc['_revision'] as number };
  }

  private _repo(): Repo {
    return repositories.find(FlowRunRecord) ?? new RunRecordRepo(this._storage);
  }
}

/** The blueprints of the engine on entities; a published version is kept as it was saved first. */
class EntityBlueprintStore implements BlueprintStore {
  private _isBackfilled = false;

  constructor(private readonly _storage: EntityFlowStorage) {}

  async save(blueprint: BlueprintJson): Promise<void> {
    const id = `${blueprint.fqn}@${String(blueprint.version)}`;
    if ((await this._repo().find(id)) !== undefined) {
      return;
    }
    try {
      await this._repo().insert({
        id,
        status: 'published',
        fqn: blueprint.fqn,
        version: blueprint.version,
        blueprint,
      });
    } catch (e) {
      // Another pod saved the same version at the same moment: a published version is the same.
      if (!(e instanceof UniqueConflictError)) {
        throw e;
      }
    }
  }

  async findLatest(fqn: string): Promise<BlueprintJson | undefined> {
    await this._backfill();
    const page = await this._repo().list(
      {
        where: [
          { name: 'fqn', op: 'eq', values: [fqn] },
          { name: 'status', op: 'eq', values: ['published'] },
        ],
        orderBy: [{ name: 'version', direction: 'desc' }],
      } as never,
      { limit: 1, offset: 0, isConsistent: true },
    );
    return page.items[0]?.['blueprint'] as BlueprintJson | undefined;
  }

  async find(ref: string): Promise<BlueprintJson | undefined> {
    const doc = await this._repo().find(ref);
    return doc === undefined ? undefined : (doc['blueprint'] as BlueprintJson);
  }

  /**
   * Gives the records kept before 0.1.10 (no `fqn`, `version`, maybe no `status`) the fields
   * `findLatest` reads, once per process: a version saved then was published.
   */
  private async _backfill(): Promise<void> {
    if (this._isBackfilled) {
      return;
    }
    for (;;) {
      const page = await this._repo().list({ where: [{ name: 'fqn', op: 'undefined' }] } as never, {
        limit: PAGE,
        offset: 0,
        isConsistent: true,
      });
      for (const doc of page.items) {
        const blueprint = doc['blueprint'] as BlueprintJson;
        await this._repo().update(
          doc['id'] as string,
          {
            fqn: blueprint.fqn,
            version: blueprint.version,
            ...(doc['status'] === undefined ? { status: 'published' } : {}),
          },
          doc._revision === undefined ? {} : { revision: doc._revision },
        );
      }
      if (page.items.length < PAGE) {
        break;
      }
    }
    this._isBackfilled = true;
  }

  private _repo(): Repo {
    return blueprintRepo(this._storage);
  }
}

/**
 * The repository of the blueprints, made at its first use.
 * @internal
 */
export function blueprintRepo(storage: EntityFlowStorage): Repo {
  return repositories.find(FlowBlueprintRecord) ?? new BlueprintRecordRepo(storage);
}

/** The runs of the engine on entities: `flowEngine.use({ runs: entityRunStore() })`. */
export function entityRunStore(storage: EntityFlowStorage = {}): RunStore {
  return new EntityRunStore(storage);
}

/** The blueprints of the engine on entities: `flowEngine.use({ blueprints: entityBlueprintStore() })`. */
export function entityBlueprintStore(storage: EntityFlowStorage = {}): BlueprintStore {
  return new EntityBlueprintStore(storage);
}
