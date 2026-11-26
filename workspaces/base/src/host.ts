import { Injectable, logger, OnDrain, OnReady, settings } from '@leyyo/core';
import { FlowSettings } from './flow.settings.ts';
import { flowRecoveries } from './flow-recoveries.ts';

const log = logger.named('leyyo.flow.FlowHost');

/** The recovery loop: a round at start, then one every `FlowSettings.intervalMs`. */
class RecoveryLoop {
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
      log.error('the recovery of flow runs stopped with an error', e);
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
      await flowRecoveries.runAll();
      if (this._hasStopped()) {
        return;
      }
      const wait = Math.max(1, settings.get(FlowSettings).intervalMs);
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
 * Puts the recovery of flow runs into the lifecycle: from the ready stage to the drain, a round
 * at start and one every `FlowSettings.intervalMs`, each asking every registered recovery to take
 * over the runs whose owner died. Joins the application when the package is imported.
 */
@Injectable()
export class FlowHost {
  private readonly _loop = new RecoveryLoop();

  /** Starts the recovery. */
  @OnReady()
  start(): Promise<void> {
    this._loop.start();
    return Promise.resolve();
  }

  /** Stops the recovery after its running round. */
  @OnDrain()
  async stop(): Promise<void> {
    await this._loop.stop();
  }
}
