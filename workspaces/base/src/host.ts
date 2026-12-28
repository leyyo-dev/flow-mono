import {
  type HookCall,
  Injectable,
  logger,
  OnDrain,
  OnServe,
  settings,
  timeLimits,
} from '@leyyo/core';
import { FlowRecoveryStoppedError } from './errors/flow-recovery-stopped.error.ts';
import { FlowSettings } from './flow.settings.ts';
import { flowRecoveries } from './flow-recoveries.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('FlowHost'));

/** The recovery loop: a round at start, then one every `FlowSettings.intervalMs`. */
class RecoveryLoop {
  private _running: Promise<void> | undefined;
  private _rounds: AbortController | undefined;
  /**
   * The loop that is current; a loop of an earlier generation (one whose stop timed out while a
   * round stalled) may still settle later, and then must not clear the state of the current one.
   */
  private _generation = 0;
  /** Ends the wait between two rounds; set only while the loop waits. */
  private _wake: (() => void) | undefined;

  start(): void {
    // A loop whose stop began is not running any more, even while a stalled round of it has not
    // settled: a start after a timed-out stop runs a new loop.
    if (this._running !== undefined && this._rounds?.signal.aborted !== true) {
      return;
    }
    const generation = ++this._generation;
    const rounds = new AbortController();
    this._rounds = rounds;
    this._running = Promise.resolve()
      .then(() => this._loop(rounds.signal))
      .catch((e: unknown) => {
        if (!rounds.signal.aborted || e !== rounds.signal.reason) {
          log.error('the recovery of flow runs stopped with an error', e);
        }
      })
      .finally(() => {
        if (this._generation === generation) {
          this._running = undefined;
          this._rounds = undefined;
        }
      });
  }

  /** Aborts the rounds and waits for the running one: at most `timeoutMs` when given. */
  async stop(timeoutMs?: number): Promise<void> {
    this._rounds?.abort(new FlowRecoveryStoppedError());
    this._wake?.();
    const running = this._running;
    if (running === undefined) {
      return;
    }
    if (timeoutMs === undefined) {
      await running;
      return;
    }
    if (await timeLimits.outlasts(running, timeoutMs)) {
      log.warn('flow recovery did not stop within the drain budget', { timeoutMs });
    }
  }

  private async _loop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await flowRecoveries.runAll(undefined, signal);
      signal.throwIfAborted();
      const wait = Math.max(1, settings.get(FlowSettings).intervalMs);
      let wake: (() => void) | undefined;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
        this._wake = wake;
      });
      if (this._wake === wake) {
        this._wake = undefined;
      }
    }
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
  @OnServe()
  start(): Promise<void> {
    this._loop.start();
    return Promise.resolve();
  }

  /**
   * Stops new recovery work and waits for the active round: within half of the drain budget when
   * the lifecycle gives one, else (a direct call, or a budget of `0`) until the round ends, so the
   * record store never closes under a takeover that still writes.
   */
  @OnDrain()
  async stop(call?: HookCall): Promise<void> {
    const timeoutMs =
      call !== undefined && call.timeoutMs > 0
        ? Math.max(1, Math.floor(call.timeoutMs / 2))
        : undefined;
    await this._loop.stop(timeoutMs);
  }
}
