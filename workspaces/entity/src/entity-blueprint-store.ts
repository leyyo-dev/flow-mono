import { Field } from '@leyyo/core';
import {
  Entity,
  Filterable,
  Sortable,
  Repo,
  repositories,
  UniqueConflictError,
} from '@leyyo/entity';
import { flowBlueprintStores, type BlueprintStore } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';
import { FQN } from './namespace.ts';

/**
 * Where the engine's blueprints are kept on entities. The runs are system records of
 * `@leyyo/flow-records` (`FlowRunRecords`) since 2026-12-02.
 */
export interface EntityFlowStorage {
  /** The record store, by name; `main` when missing. */
  readonly store?: string;
  /** The collection of the blueprints; `flow_blueprints` when missing. */
  readonly blueprints?: string;
}

const PAGE = 100;

/** A blueprint as an entity record, by its reference (`fqn@version`). */
@Entity(FQN, { softDelete: false })
export class FlowBlueprintRecord {
  @Field('leyyo.core.PlainText')
  id!: string;
  /**
   * `draft` (still changed), `published` (never changed again) or `archived` (its triggers stop;
   * a run started by hand still runs it).
   */
  @Field('leyyo.core.PlainText')
  @Filterable()
  status!: string;
  /** The FQN and version of the flow, for "the latest published" of a `FlowCall`. */
  @Field('leyyo.core.PlainText')
  @Filterable()
  fqn!: string;
  @Field('leyyo.core.Integer')
  @Filterable()
  @Sortable()
  version!: number;
  @Field('unknown')
  blueprint!: unknown;
  /** The samples of the simulations of the version (`flowBlueprints.saveSamples`). */
  @Field('unknown')
  samples?: unknown;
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

/** The blueprints of the engine on entities; a published version is kept as it was saved first. */
class EntityBlueprintStore implements BlueprintStore {
  private _isBackfilled = false;

  constructor(private readonly _storage: EntityFlowStorage) {}

  /** Where the blueprints are kept, for `flowBlueprints`. */
  get storage(): EntityFlowStorage {
    return this._storage;
  }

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

/**
 * Where the blueprint store `main` keeps the blueprints when it is on entities
 * (`FlowBlueprintEntity`); the defaults otherwise.
 * @internal
 */
export function mainBlueprintStorage(): EntityFlowStorage {
  const main = flowBlueprintStores.find();
  return main instanceof EntityBlueprintStore ? main.storage : {};
}

/**
 * The blueprints of the engine on entities; `FlowBlueprintEntity` attaches them.
 * @internal
 */
export function entityBlueprintStore(storage: EntityFlowStorage = {}): BlueprintStore {
  return new EntityBlueprintStore(storage);
}
