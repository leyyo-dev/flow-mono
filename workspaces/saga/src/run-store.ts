import { randomUUID } from 'node:crypto';
import { DeveloperError } from '@leyyo/core';
import { Repo, repositories } from '@leyyo/entity';
import { SagaRun, type SagaRunRecord } from './saga-run.ts';

/** Where the runs of the sagas are kept: `sagas.configure({ ... })`. */
export interface SagaStorage {
  /** The record store, by name; `main` when missing. */
  readonly store?: string;
  /** The collection of the runs; `saga_runs` when missing. */
  readonly collection?: string;
  /**
   * The outbox collection the end events go to, the one the application's `EntityOutbox` reads;
   * `outbox` when missing.
   */
  readonly outboxCollection?: string;
}

/** The repository of the runs. */
class SagaRunRepo extends Repo<SagaRunRecord> {
  constructor(storage: SagaStorage) {
    super(SagaRun, {
      ...(storage.store === undefined ? {} : { store: storage.store }),
      collection: storage.collection ?? 'saga_runs',
      ...(storage.outboxCollection === undefined
        ? {}
        : { outboxCollection: storage.outboxCollection }),
      // The driver gives the ids: the caller's own, or a UUID.
      ids: 'given',
      leyyoOwned: true,
    });
  }
}
/**
 * Where the runs are kept, and who this process is among the drivers.
 * @internal
 */
export interface RunStore {
  /** The name of this process in the `owner` of the runs it drives. */
  readonly owner: string;
  /** Where the runs are kept, as `configure` set it. */
  readonly storage: SagaStorage;
  /**
   * Sets where the runs are kept, before the repository is made.
   * @throws {DeveloperError} `leyyo.flow.saga.late-configure` once the repository exists.
   */
  configure(storage: SagaStorage): void;
  /** The repository of the runs, made at its first use. */
  repo(): Repo<SagaRunRecord>;
  /** Forgets the storage. Only for tests. */
  $testReset(): void;
}

class RunStoreImpl implements RunStore {
  readonly owner: string = randomUUID();
  private _storage: SagaStorage = {};

  get storage(): SagaStorage {
    return this._storage;
  }

  configure(storage: SagaStorage): void {
    if (repositories.find(SagaRun) !== undefined) {
      throw new DeveloperError(
        'leyyo.flow.saga.late-configure',
        'sagas.configure is called after the repository of the runs was made',
        {
          hint: 'The repository of the runs is made once, at the bootstrap of the application (SagaHost) or at the first start of a saga, with the storage set before.',
          fix: "Call sagas.configure({ store: 'orders' }) where the application sets up its stores, before it starts.",
        },
      );
    }
    this._storage = { ...storage };
  }

  repo(): Repo<SagaRunRecord> {
    const found = repositories.find(SagaRun);
    return found === undefined
      ? new SagaRunRepo(this._storage)
      : (found as unknown as Repo<SagaRunRecord>);
  }

  $testReset(): void {
    this._storage = {};
  }
}

/**
 * Where the runs are kept.
 * @internal
 */
export const runStore: RunStore = new RunStoreImpl();
