import { Injectable, logger, OnBootstrap, OnDrain, OnReady, settings } from '@leyyo/core';
import { SagaSettings } from './saga.settings.ts';
import { sagas } from './sagas.ts';

const log = logger.named('leyyo.flow.saga.SagaHost');

/** The recovery loop: a round at start, then one every `SagaSettings.intervalMs`. */
class SagaRecovery {
  private _running: Promise<void> | undefined;
  private _isStopping = false;
  /** Ends the wait between two rounds; set only while the loop waits. */
  private _wake: (() => void) | undefined;

  start(): void {
    if (this._running !== undefined) {
      return;
    }
    this._isStopping = false;
    this._running = this._loop().catch((e: unknown) => {
      log.error('the saga recovery stopped with an error', e);
    });
  }

  async stop(): Promise<void> {
    this._isStopping = true;
    this._wake?.();
    await this._running;
    this._running = undefined;
  }

  private async _loop(): Promise<void> {
    while (!this._hasStopped()) {
      try {
        await sagas.recover();
      } catch (e) {
        log.warn('a saga recovery round failed', e);
      }
      if (this._hasStopped()) {
        return;
      }
      const wait = Math.max(1, settings.get(SagaSettings).intervalMs);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        this._wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this._wake = undefined;
    }
  }

  /** Read through a method, so a `stop` during a round is seen after it. */
  private _hasStopped(): boolean {
    return this._isStopping;
  }
}

/**
 * Puts the sagas into the lifecycle: the repository of the runs is made at bootstrap (so
 * `leyyo run entity.schema` plans its collection), and the recovery runs from the ready stage to
 * the drain, a round at start and one every `SagaSettings.intervalMs`, taking over the runs whose
 * driver died. Joins the application when the package is imported. Never call it yourself.
 */
@Injectable()
export class SagaHost {
  private readonly _recovery = new SagaRecovery();

  /** Makes the repository of the runs. */
  @OnBootstrap()
  prepare(): Promise<void> {
    const { store, collection } = sagas.runs.storage;
    log.debug('saga runs kept', { store, collection });
    return Promise.resolve();
  }

  /** Starts the recovery. */
  @OnReady()
  start(): Promise<void> {
    this._recovery.start();
    return Promise.resolve();
  }

  /** Stops the recovery after its running round. */
  @OnDrain()
  async stop(): Promise<void> {
    await this._recovery.stop();
  }
}
