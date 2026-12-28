import { logger } from '@leyyo/core';
import { runWrites } from './run-writes.ts';
import type { SagaRunRecord } from './saga-run.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('RunLease'));

/**
 * Keeps the lease of a run while a command of it runs: renewed every third of `leaseMs`. Only a
 * write of another driver ends it; an error of the store is tried again at the next beat.
 */
export class RunLease<D> {
  private readonly _lost = new AbortController();
  private _timer: NodeJS.Timeout | undefined;
  private _beat: Promise<void> = Promise.resolve();
  private _isEnded = false;

  constructor(private _run: SagaRunRecord<D>) {
    this._plan();
  }

  /** Aborted once another driver took the run over. */
  get lost(): AbortSignal {
    return this._lost.signal;
  }

  /**
   * Ends the renewing, after the write under way; answers the run as it is stored now.
   * @throws {RevisionConflictError} when another driver took the run over.
   */
  async end(): Promise<SagaRunRecord<D>> {
    this._isEnded = true;
    clearTimeout(this._timer);
    await this._beat;
    this._lost.signal.throwIfAborted();
    return this._run;
  }

  private _plan(): void {
    this._timer = setTimeout(
      () => {
        this._beat = this._renew();
      },
      Math.max(1, Math.floor(runWrites.leaseMs / 3)),
    );
    this._timer.unref();
  }

  private async _renew(): Promise<void> {
    try {
      this._run = await runWrites.write(this._run, runWrites.lease());
    } catch (e) {
      if (runWrites.isTakenOver(e)) {
        this._lost.abort(e);
        return;
      }
      log.warn('the lease of a saga run could not be renewed; tried again', e, {
        saga: this._run.saga,
        id: this._run.id,
      });
    }
    if (!this._isEnded) {
      this._plan();
    }
  }
}
