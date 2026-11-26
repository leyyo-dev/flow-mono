import { timerDelayer, type FlowDelayer } from '@leyyo/flow';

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

  /** Wakes the run at `at`. */
  schedule(runId: string, at: string): Promise<void> {
    this._delayer ??= timerDelayer((id, when) => this._wake(id, when));
    return this._delayer.schedule(runId, at);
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
