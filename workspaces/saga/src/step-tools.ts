import { logger, settings, type ErrorParams } from '@leyyo/core';
import type { RetryOptions } from '@leyyo/util-retry';
import { SagaStepTimeoutError } from './errors/saga-step-timeout.error.ts';
import type { SagaPlan } from './driver.ts';
import { SagaSettings } from './saga.settings.ts';
import type { SagaStep } from './saga.ts';

const log = logger.named('leyyo.flow.saga.SagaDriver');

/** What a call of a step needs besides the run: its classifier, its retry, its time limit. */
class StepTools {
  /** Asks the classifier; one that throws counts as a refusal. */
  isRetryable(isRetryable: (error: unknown) => boolean, error: unknown): boolean {
    try {
      return isRetryable(error);
    } catch (e) {
      log.warn('an isRetryable of a saga step failed; the error counts as a refusal', e);
      return false;
    }
  }

  /** The retry of a step, else the settings'. */
  retryOf<D>(step: SagaStep<D>): RetryOptions {
    if (step.retry !== undefined) {
      return step.retry;
    }
    const s = settings.get(SagaSettings);
    return { times: s.retryTimes, delayMs: s.retryDelayMs, maxDelayMs: s.retryMaxDelayMs };
  }

  /** The call within the step's `timeoutMs`, else `SagaStepTimeoutError`. */
  async timed<D>(plan: SagaPlan<D>, step: SagaStep<D>, call: Promise<unknown>): Promise<unknown> {
    const { timeoutMs } = step;
    if (timeoutMs === undefined) {
      return call;
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const params: ErrorParams = { saga: plan.fqn, step: step.name, timeoutMs };
        reject(new SagaStepTimeoutError(params));
      }, timeoutMs);
    });
    try {
      return await Promise.race([call, late]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * The tools of the steps' calls.
 * @internal
 */
export const stepTools = new StepTools();
