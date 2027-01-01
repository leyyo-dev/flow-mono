import { createHash } from 'node:crypto';
import { Field } from '@leyyo/core';
import {
  Entity,
  Filterable,
  Sortable,
  repositories,
  UniqueConflictError,
  type EntityDocument,
  type Repo,
} from '@leyyo/entity';
import { flowBlueprintStores, type BlueprintStore } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';
import { FQN } from './leyyo/namespace.ts';
import { ownedRepo, prepareOwnedRepo } from './owned-repo.ts';

/**
 * Where the engine's blueprints are kept on entities. The runs are system records of
 * `@leyyo/flow-records` (`FlowRunRecords`) since 2026-12-02.
 */
export interface EntityFlowStorage {
  /** The record store, by name; `main` when missing. */
  readonly store?: string;
  /** The collection of the blueprints; `leyyo_flow_blueprints` when missing. */
  readonly blueprints?: string;
}

const PAGE = 100;
/** How much of the digest names a copy of a draft. */
const DIGEST_LENGTH = 32;

/** A blueprint as an entity record, by its reference (`fqn@version`). */
@Entity(FQN, { softDelete: false })
export class FlowBlueprintRecord {
  @Field('leyyo.core.PlainText')
  id!: string;
  /**
   * `draft` (still changed), `published` (never changed again) or `archived` (its triggers stop;
   * a run started by hand still runs it); `pinned` is the copy of a draft its runs go on with.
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
  /** Whether publishing it lets a trigger listen, in every pod; not for a flow the code keeps. */
  @Field('boolean')
  @Filterable()
  listens?: boolean;
  @Field('unknown')
  blueprint!: unknown;
  /** The samples of the simulations of the version (`flowBlueprints.saveSamples`). */
  @Field('unknown')
  samples?: unknown;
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
    await this._insert({
      id,
      status: 'published',
      fqn: blueprint.fqn,
      version: blueprint.version,
      blueprint,
    });
  }

  /**
   * A draft may change while a run of it waits, so the run gets a copy of the contents it starts
   * with: a record of its own (`fqn@version#digest`), one per contents, which nothing changes.
   */
  async pin(blueprint: BlueprintJson): Promise<string | undefined> {
    const ref = `${blueprint.fqn}@${String(blueprint.version)}`;
    if ((await this._repo().find(ref))?.['status'] !== 'draft') {
      return undefined;
    }
    const digest = createHash('sha256').update(JSON.stringify(blueprint)).digest('hex');
    const id = `${ref}#${digest.slice(0, DIGEST_LENGTH)}`;
    if ((await this._repo().find(id)) === undefined) {
      await this._insert({
        id,
        status: 'pinned',
        fqn: blueprint.fqn,
        version: blueprint.version,
        blueprint,
      });
    }
    return id;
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

  /** Inserts a record that never changes: one another pod inserted at the same moment is the same. */
  private async _insert(record: EntityDocument): Promise<void> {
    try {
      await this._repo().insert(record);
    } catch (e) {
      if (!(e instanceof UniqueConflictError)) {
        throw e;
      }
    }
  }

  private _repo(): Repo {
    return blueprintRepo(this._storage);
  }
}

/** The record store and the collection of the blueprints. */
function placeOf(storage: EntityFlowStorage): { store?: string | undefined; collection: string } {
  return { store: storage.store, collection: storage.blueprints ?? 'leyyo_flow_blueprints' };
}

/**
 * The repository of the blueprints: made by `FlowBlueprintEntity`, else at its first use.
 * @internal
 */
export function blueprintRepo(storage: EntityFlowStorage): Repo {
  return ownedRepo(FlowBlueprintRecord, placeOf(storage));
}

/**
 * Makes the repository of the blueprints, so the schema step plans its collection.
 * @throws {DeveloperError} `leyyo.flow.entity.second-place` when they are kept elsewhere already.
 * @internal
 */
export function prepareBlueprints(storage: EntityFlowStorage): void {
  prepareOwnedRepo(FlowBlueprintRecord, placeOf(storage));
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
 * The published flows with a trigger (`listens`); `undefined` when this process keeps no
 * blueprints on entities, so nothing is read.
 * @internal
 */
export async function publishedWithTriggers(): Promise<BlueprintJson[] | undefined> {
  const isKept = flowBlueprintStores.find() instanceof EntityBlueprintStore;
  if (!isKept && repositories.find(FlowBlueprintRecord) === undefined) {
    return undefined;
  }
  const found: BlueprintJson[] = [];
  let pageToken: string | undefined;
  for (;;) {
    const page = await blueprintRepo(mainBlueprintStorage()).list(
      {
        where: [
          { name: 'status', op: 'eq', values: ['published'] },
          { name: 'listens', op: 'true' },
        ],
        orderBy: [{ name: 'id', direction: 'asc' }],
      } as never,
      {
        limit: PAGE,
        isConsistent: true,
        shouldCount: false,
        ...(pageToken === undefined ? {} : { pageToken }),
      },
    );
    found.push(...page.items.map((d) => d['blueprint'] as BlueprintJson));
    pageToken = page.pagination.nextPageToken;
    if (page.pagination.more !== true || pageToken === undefined) {
      return found;
    }
  }
}

/**
 * The blueprints of the engine on entities; `FlowBlueprintEntity` attaches them.
 * @internal
 */
export function entityBlueprintStore(storage: EntityFlowStorage = {}): BlueprintStore {
  return new EntityBlueprintStore(storage);
}
