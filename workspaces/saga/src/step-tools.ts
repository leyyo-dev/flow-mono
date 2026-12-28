import { BaseError, DeveloperError, logger, settings } from '@leyyo/core';
import type { RetryOptions } from '@leyyo/util-retry';
import { SagaResultError } from './errors/saga-result.error.ts';
import { SagaTimeoutError } from './errors/saga-timeout.error.ts';
import type { SagaPlan } from './driver.ts';
import { SagaSettings } from './saga.settings.ts';
import type { SagaRunRecord } from './saga-run.ts';
import type { SagaStep } from './saga.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('SagaDriver'));

/** What a call of a step needs besides the run: its classifier, its retry, its result. */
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
    return step.retry ?? this.defaultRetry();
  }

  /** The retry of the settings. */
  defaultRetry(): Required<Pick<RetryOptions, 'times' | 'delayMs' | 'maxDelayMs'>> {
    const s = settings.get(SagaSettings);
    return { times: s.retryTimes, delayMs: s.retryDelayMs, maxDelayMs: s.retryMaxDelayMs };
  }

  /** Whether the run's deadline passed. */
  isPastDeadline<D>(run: SagaRunRecord<D>): boolean {
    return run.deadline !== undefined && run.deadline <= new Date().toISOString();
  }

  /** The error of a run past its saga's `timeoutMs`. */
  timeoutOf<D>(plan: SagaPlan<D>): SagaTimeoutError {
    return new SagaTimeoutError({ saga: plan.fqn, timeoutMs: plan.timeoutMs ?? 0 });
  }

  /**
   * What a command answered, as the run keeps it: JSON, `null` for nothing.
   * @throws {SagaResultError} for a value JSON cannot hold.
   */
  resultOf<D>(plan: SagaPlan<D>, step: SagaStep<D>, result: unknown): unknown {
    try {
      const json = JSON.stringify(result) as string | undefined;
      return json === undefined ? null : JSON.parse(json);
    } catch (e) {
      throw this.unkeptOf(plan, step, e);
    }
  }

  /** The error of a step whose result cannot be kept. */
  unkeptOf<D>(plan: SagaPlan<D>, step: SagaStep<D>, cause: unknown): SagaResultError {
    const reason = BaseError.cast(cause).message;
    return new SagaResultError({ saga: plan.fqn, step: step.name, reason });
  }
}

/**
 * The tools of the steps' calls.
 * @internal
 */
export const stepTools = new StepTools();
