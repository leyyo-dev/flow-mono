import { logger, settings } from '@leyyo/core';
import { RecordNotFoundError } from '@leyyo/entity';
import { sagaDriver, type SagaPlan } from './driver.ts';
import { SagaRunNotFailedError } from './errors/saga-run-not-failed.error.ts';
import { runStore } from './run-store.ts';
import { sagaIsolation } from './saga-isolation.ts';
import type { SagaRunRecord } from './saga-run.ts';
import { SagaSettings } from './saga.settings.ts';

const log = logger.named('leyyo.flow.saga.SagaOperations');

/**
 * What a person does with a `failed` run: try its compensation again from where it stopped, or
 * close it as handled.
 * @internal
 */
export class SagaOperations {
  constructor(private readonly _planOf: (fqn: string) => SagaPlan<object> | undefined) {}

  /** Tries the compensation of a failed run again from where it stopped; see `Sagas`. */
  async retryCompensation(id: string): Promise<SagaRunRecord<object>> {
    const run = await this._failed(id);
    const plan = this._planOf(run.saga);
    if (plan === undefined) {
      throw new RecordNotFoundError({ entity: 'leyyo.flow.saga.SagaRun', id });
    }
    const claimed = (await runStore.repo().update(
      id,
      {
        status: 'compensating',
        attempts: 0,
        owner: runStore.owner,
        leaseUntil: new Date(
          Date.now() + Math.max(1, settings.get(SagaSettings).leaseMs),
        ).toISOString(),
      },
      { revision: run._revision, unset: ['compensationError', 'finishedAt'] },
    )) as SagaRunRecord<object>;
    log.info('a failed saga run tries its compensation again', { saga: run.saga, id });
    return sagaDriver.drive(plan, claimed);
  }

  /** Closes a failed run as handled by a person, with an optional note; see `Sagas`. */
  async close(id: string, note: string | undefined): Promise<SagaRunRecord<object>> {
    const run = await this._failed(id);
    log.info('a failed saga run is closed as handled', { saga: run.saga, id });
    return (await runStore
      .repo()
      .update(
        id,
        { closedAt: new Date().toISOString(), ...(note === undefined ? {} : { closeNote: note }) },
        { revision: run._revision },
      )) as SagaRunRecord<object>;
  }

  /**
   * The run when it is `failed` and not closed.
   * @throws {RecordNotFoundError} also for a run of another isolation than the call's.
   * @throws {SagaRunNotFailedError}
   */
  private async _failed(id: string): Promise<SagaRunRecord<object>> {
    const run = (await runStore.repo().get(id)) as SagaRunRecord<object>;
    if (!sagaIsolation.isOwn(run)) {
      // A person of another tenant never moves the run, nor learns that it exists.
      throw new RecordNotFoundError({ entity: 'leyyo.flow.saga.SagaRun', id });
    }
    if (run.status !== 'failed' || run.closedAt !== undefined) {
      throw new SagaRunNotFailedError({
        id,
        saga: run.saga,
        status: run.closedAt === undefined ? run.status : 'closed',
      });
    }
    return run;
  }
}
