import { asl, settings } from '@leyyo/core';
import { RecordNotFoundError, RevisionConflictError, type RecordOutboxEvent } from '@leyyo/entity';
import { runStore } from './run-store.ts';
import type { SagaRunRecord } from './saga-run.ts';
import { SagaSettings } from './saga.settings.ts';

/** The changes of a write of a run. */
export type RunChanges = Partial<
  Pick<
    SagaRunRecord,
    | 'status'
    | 'step'
    | 'results'
    | 'error'
    | 'compensationError'
    | 'attempts'
    | 'takeOvers'
    | 'owner'
    | 'leaseUntil'
    | 'finishedAt'
    | 'waitKey'
    | 'waitUntil'
  >
>;

/** The fields that tell a write of this process from another one. */
const MARKS = ['status', 'step', 'attempts', 'owner', 'leaseUntil', 'finishedAt'] as const;
/** The lease of a run that was let go: over since ever, so the next recovery round takes it. */
const FREE = new Date(0).toISOString();

/** The writes of the driver of a run, each under the revision of the run it read. */
class RunWrites {
  /**
   * Writes changes of the run. One whose answer was lost (the connection broke after the store
   * wrote it) is found done and answered, so the driver goes on instead of taking its own write for
   * another driver's.
   * @throws {RevisionConflictError} when another driver wrote the run first.
   */
  async write<D>(
    run: SagaRunRecord<D>,
    changes: RunChanges,
    extra: {
      readonly events?: readonly RecordOutboxEvent[];
      readonly unset?: readonly string[];
    } = {},
  ): Promise<SagaRunRecord<D>> {
    try {
      const next = await runStore
        .repo()
        .update(run.id, changes, { revision: run._revision, ...extra });
      return next as SagaRunRecord<D>;
    } catch (e) {
      const written = await this._writtenOf(run, changes);
      if (written === undefined) {
        throw e;
      }
      return written;
    }
  }

  /** Lets the run go: unowned, its lease over, so any pod goes on with it at once. */
  release<D>(run: SagaRunRecord<D>): Promise<SagaRunRecord<D>> {
    return this.write(run, { leaseUntil: FREE }, { unset: ['owner'] });
  }

  /** The owner and the end of a lease taken now. */
  lease(): { readonly owner: string; readonly leaseUntil: string } {
    return {
      owner: runStore.owner,
      leaseUntil: new Date(Date.now() + this.leaseMs).toISOString(),
    };
  }

  /** How long a lease holds. */
  get leaseMs(): number {
    return Math.max(1, settings.get(SagaSettings).leaseMs);
  }

  /** Whether an error of a write says that another driver took the run over. */
  isTakenOver(error: unknown): boolean {
    return error instanceof RevisionConflictError || error instanceof RecordNotFoundError;
  }

  /** The stored run when it is the run with these very changes; `undefined` when it is not. */
  private async _writtenOf<D>(
    run: SagaRunRecord<D>,
    changes: RunChanges,
  ): Promise<SagaRunRecord<D> | undefined> {
    let stored: SagaRunRecord<D> | undefined;
    try {
      // A context of its own: the memo of the call may hold the run as it was before the write.
      stored = (await asl.run('saga', () => runStore.repo().find(run.id))) as
        SagaRunRecord<D> | undefined;
    } catch {
      // The store does not answer: the error of the write tells it.
      return undefined;
    }
    const isOurs =
      stored?._revision === run._revision + 1 &&
      MARKS.every((mark) => changes[mark] === undefined || changes[mark] === stored[mark]);
    return isOurs ? stored : undefined;
  }
}

/**
 * The writes of the runs.
 * @internal
 */
export const runWrites = new RunWrites();
