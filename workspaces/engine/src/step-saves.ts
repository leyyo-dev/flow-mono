import { BaseError, logger } from '@leyyo/core';
import type { FlowDelayer } from '@leyyo/flow';
import { retryTool } from '@leyyo/util-retry';
import { RunChangedError } from './errors/run-changed.error.ts';
import { StepOutputError } from './errors/step-output.error.ts';
import { runInbox } from './run-inbox.ts';
import type { FlowRun, RunStore } from './run-types.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('StepSaves'));
/** How a write after a step is tried again: a step done is never run again for a moment's outage. */
const RETRY = { times: 3, delayMs: 100, maxDelayMs: 1000 };

/** Saves what a step did: its work is done, so the write is tried again, never the step. */
class StepSaves {
  /**
   * Writes the run a step left; one whose answer was lost is found done.
   * @throws {RunChangedError} when another write came first.
   * @throws {StepOutputError} when the store takes other writes of the run, but never this one; an
   * outage throws the store's own error.
   */
  async save(runs: RunStore, next: FlowRun, base: FlowRun, step: string): Promise<FlowRun> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await runInbox.save(runs, next, base);
      } catch (e) {
        if (e instanceof RunChangedError) {
          const stored = attempt === 1 ? undefined : await runs.find(next.id);
          if (stored !== undefined && runInbox.isStored(stored, next)) {
            return stored;
          }
          throw e;
        }
        if (attempt > RETRY.times) {
          return this._probe(runs, next, base, step);
        }
        log.warn('the write of a step failed; tried again', e, { run: next.id, step, attempt });
        await retryTool.wait(retryTool.delayOf(RETRY, attempt));
      }
    }
  }

  /** Writes the run as it was, which fails in an outage, then the refused one a last time. */
  private async _probe(
    runs: RunStore,
    next: FlowRun,
    base: FlowRun,
    step: string,
  ): Promise<FlowRun> {
    const held = await runInbox.save(runs, base, base);
    try {
      return await runInbox.save(runs, runInbox.onto(next, base, held), held);
    } catch (e) {
      if (e instanceof RunChangedError) {
        throw e;
      }
      throw new StepOutputError({ step, reason: BaseError.cast(e).message });
    }
  }

  /** Sets the timer of a wait; when the delayer refuses it, the recovery ends the wait in time. */
  async schedule(delayer: FlowDelayer, run: FlowRun, at: string): Promise<void> {
    try {
      await retryTool.run(() => delayer.schedule(run.id, at), RETRY);
    } catch (e) {
      log.error('the time of a wait could not be set; the recovery ends it', e, {
        run: run.id,
        at,
      });
    }
  }
}

/** The saves of steps; never exported from the package. */
export const stepSaves = new StepSaves();
