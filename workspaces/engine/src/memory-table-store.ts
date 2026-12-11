import type { TableStore } from './types.ts';

/** The named tables in the memory of one process, filled by `save`. */
export interface MemoryTableStore extends TableStore {
  /**
   * Keeps a version of a table (`velo.tax.Rates@2`) as it was saved first: a change is a new
   * version.
   */
  save(ref: string, table: unknown): Promise<void>;
}

/** Tables in the memory of one process: for tests and tables the application loads at start. */
class MemoryTableStoreImpl implements MemoryTableStore {
  private readonly _tables = new Map<string, string>();

  find(ref: string): Promise<unknown> {
    const json = this._tables.get(ref);
    return Promise.resolve(json === undefined ? undefined : (JSON.parse(json) as unknown));
  }

  save(ref: string, table: unknown): Promise<void> {
    if (!this._tables.has(ref)) {
      this._tables.set(ref, JSON.stringify(table));
    }
    return Promise.resolve();
  }
}

/**
 * A new store of tables in memory (`flowTableStores.attachMemory()`).
 * @internal
 */
export function memoryTableStore(): MemoryTableStore {
  return new MemoryTableStoreImpl();
}
