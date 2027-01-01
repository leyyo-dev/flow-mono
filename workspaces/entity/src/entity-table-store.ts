import { DeveloperError, Field } from '@leyyo/core';
import { Entity, UniqueConflictError, type Repo } from '@leyyo/entity';
import type { TableStore } from '@leyyo/flow-engine';
import { FQN } from './leyyo/namespace.ts';
import { ownedRepo, prepareOwnedRepo } from './owned-repo.ts';

/** Where the named tables of the flows are kept on entities. */
export interface EntityTableStorage {
  /** The record store, by name; `main` when missing. */
  readonly store?: string;
  /** The collection of the tables; `leyyo_flow_tables` when missing. */
  readonly tables?: string;
}

/** A named table of `Lookup` or `DecisionTable` with its version (`velo.tax.Rates@2`). */
@Entity(FQN, { softDelete: false })
export class FlowTableRecord {
  @Field('leyyo.core.PlainText')
  id!: string;
  /** The table as the node reads it: a map of a lookup, or `{ hitPolicy, rows }`. */
  @Field('unknown')
  table!: unknown;
}

/** The record store and the collection of the named tables. */
function placeOf(storage: EntityTableStorage): { store?: string | undefined; collection: string } {
  return { store: storage.store, collection: storage.tables ?? 'leyyo_flow_tables' };
}

/** The named tables on entities, and their saving. */
export interface EntityTableStore extends TableStore {
  /**
   * Keeps a version of a table; a version kept already must be the same, since flows read it
   * by name: a change is a new version.
   * @throws {DeveloperError} `leyyo.flow.entity.invalid-table-ref` for a name without its version
   * (`fqn@version`), `leyyo.flow.entity.changed-table` for other contents under a kept version.
   */
  save(ref: string, table: unknown): Promise<void>;
}

const REF = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)*\.[A-Z][A-Za-z0-9]*@[1-9]\d*$/;

class EntityTableStoreImpl implements EntityTableStore {
  constructor(private readonly _storage: EntityTableStorage) {}

  async find(ref: string): Promise<unknown> {
    const doc = await this._repo().find(ref);
    return doc?.['table'];
  }

  async save(ref: string, table: unknown): Promise<void> {
    if (!REF.test(ref)) {
      throw new DeveloperError(
        'leyyo.flow.entity.invalid-table-ref',
        `${ref} is no name of a table with its version`,
        { ref, fix: "Name a table with its version: 'velo.tax.Rates@2'." },
      );
    }
    const kept = await this.find(ref);
    if (kept === undefined) {
      try {
        await this._repo().insert({ id: ref, table });
        return;
      } catch (e) {
        // Another pod saved the same version at the same moment: it must be the same table.
        if (!(e instanceof UniqueConflictError)) {
          throw e;
        }
      }
    }
    if (this._canonical(await this.find(ref)) !== this._canonical(table)) {
      throw new DeveloperError(
        'leyyo.flow.entity.changed-table',
        `The table ${ref} is kept with other contents; a change is a new version`,
        { ref },
      );
    }
  }

  /** JSON with the keys of every object in order: a store may keep them in another (jsonb). */
  private _canonical(value: unknown): string {
    return JSON.stringify(value, (_key, v: unknown) =>
      typeof v === 'object' && v !== null && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
        : v,
    );
  }

  private _repo(): Repo {
    return ownedRepo(FlowTableRecord, placeOf(this._storage));
  }
}

/**
 * Makes the repository of the named tables, so the schema step plans its collection.
 * @throws {DeveloperError} `leyyo.flow.entity.second-place` when they are kept elsewhere already.
 * @internal
 */
export function prepareTables(storage: EntityTableStorage): void {
  prepareOwnedRepo(FlowTableRecord, placeOf(storage));
}

/**
 * The named tables on entities; `FlowTableEntity` attaches them.
 * @internal
 */
export function entityTableStore(storage: EntityTableStorage = {}): EntityTableStore {
  return new EntityTableStoreImpl(storage);
}
