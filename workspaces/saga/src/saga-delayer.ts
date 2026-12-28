import { logger } from '@leyyo/core';
import { timerDelayer, type FlowDelayer } from '@leyyo/flow';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('SagaDelayer'));

/**
 * The delayer of the sagas' waits and deadlines: timers of this process until the application
 * attaches one (`sagas.use({ delayer })`). Its wake is set by the waits, so the driver and the waits
 * share it without importing each other.
 */
class SagaDelayer {
  private _wake: (runId: string, at: string) => Promise<unknown> = () => Promise.resolve();
  private _delayer: FlowDelayer | undefined;

  /** The wake the delayer calls: `sagas.wake(runId, at)`. */
  onWake(wake: (runId: string, at: string) => Promise<unknown>): void {
    this._wake = wake;
  }

  use(delayer: FlowDelayer): void {
    this._delayer = delayer;
  }

  /**
   * Wakes the run at `at`. A delayer that fails is logged and stops no run: its wait or deadline is
   * written, and the recovery ends it in time.
   */
  async schedule(runId: string, at: string): Promise<void> {
    this._delayer ??= timerDelayer((id, when) => this._wake(id, when));
    try {
      await this._delayer.schedule(runId, at);
    } catch (e) {
      log.warn('the timer of a saga run could not be set; the recovery wakes it', e, {
        id: runId,
        at,
      });
    }
  }

  $testReset(): void {
    this._delayer = undefined;
  }
}

/**
 * The one delayer holder of the package.
 * @internal
 */
export const sagaDelayer = new SagaDelayer();
