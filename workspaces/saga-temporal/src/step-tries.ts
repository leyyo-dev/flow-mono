import { asl, callSignal, logger, timeLimits } from '@leyyo/core';
import { SagaStepTimeoutError } from '@leyyo/flow-saga';
import { Context } from '@temporalio/activity';
import { BEAT_MS, SETTLE_MS } from './step-limits.ts';
import type { StepCall } from './workflow-types.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('StepTries'));

/** The longest timer of Node; a longer limit is none for one try. */
const MAX_TIMER_MS = 2_147_483_647;

/** Runs one try of a step's command within its time, never leaving it behind unseen. */
class StepTries {
  /**
   * The answer of `work`, which runs in a context whose `callSignal` is aborted at the limit of the
   * try. A try past it fails with `SagaStepTimeoutError` only once its work ended, so neither the
   * next try nor the compensation overtakes it; work that ignores the signal for `SETTLE_MS` more
   * is given up. Meanwhile the try beats, so Temporal tells a slow step from a dead worker.
   */
  async run<T>(call: StepCall, work: () => Promise<T>): Promise<T> {
    const limitMs = this._limitOf(call);
    const late = new SagaStepTimeoutError({ saga: call.saga, step: call.step, timeoutMs: limitMs });
    if (limitMs <= 0) {
      throw late;
    }
    const context = Context.current();
    const beat = setInterval(() => {
      context.heartbeat();
    }, BEAT_MS);
    const controller = new AbortController();
    try {
      const running = asl.run('saga', () => {
        callSignal.set(controller.signal);
        return work();
      });
      if (limitMs > MAX_TIMER_MS || !(await timeLimits.outlasts(running, limitMs))) {
        return await running;
      }
      controller.abort(late);
      if (await timeLimits.outlasts(running, SETTLE_MS)) {
        log.error(
          'a try of a saga step is given up while it still runs; it may end after its undo',
          {
            saga: call.saga,
            id: call.runId,
            step: call.step,
            waitedMs: limitMs + SETTLE_MS,
          },
        );
      }
      throw late;
    } finally {
      clearInterval(beat);
    }
  }

  /** The time of this try: the step's `timeoutMs`, or what is left of the saga's when shorter. */
  private _limitOf(call: StepCall): number {
    const { scheduledTimestampMs, currentAttemptScheduledTimestampMs } = Context.current().info;
    // Both times are the server's, so the clock of this worker does not matter.
    const passedMs = currentAttemptScheduledTimestampMs - scheduledTimestampMs;
    return Math.min(call.timeoutMs ?? Infinity, (call.leftMs ?? Infinity) - passedMs);
  }
}

/** The tries of the steps' commands; never exported from the package. */
export const stepTries = new StepTries();
