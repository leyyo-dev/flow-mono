import { DeveloperError, logger, settings, type ErrorParams } from '@leyyo/core';
import type { RetryOptions } from '@leyyo/util-retry';
import { SagaStepTimeoutError } from './errors/saga-step-timeout.error.ts';
import type { SagaPlan } from './driver.ts';
import { SagaSettings } from './saga.settings.ts';
import type { SagaRunRecord } from './saga-run.ts';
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

  /**
   * The error of a run whose saga has other steps now than the run kept; `undefined` when they are
   * the same.
   */
  changedStepsOf<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>): DeveloperError | undefined {
    const names = plan.steps.map((s) => s.name);
    if (run.steps.join(',') === names.join(',')) {
      return undefined;
    }
    return new DeveloperError(
      'leyyo.flow.saga.steps-changed',
      `The steps of the saga ${plan.fqn} changed while a run of it was not finished`,
      {
        saga: plan.fqn,
        id: run.id,
        stored: run.steps,
        defined: names,
        hint: 'A run keeps the index of its step; another list of steps would run or undo the wrong one.',
        fix: 'Keep the steps of a saga while runs of it are open; for a new flow define a saga with a new FQN and let the old one finish.',
      },
    );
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
