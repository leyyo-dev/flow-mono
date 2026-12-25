import { DeveloperError } from '@leyyo/core';
import { retryTool } from '@leyyo/util-retry';
import type { SagaStep } from './saga.ts';

/** A segment of a topic: lowercase kebab-case. */
const SEGMENT = '[a-z0-9]+(-[a-z0-9]+)*';
/** An event topic or an FQN as one: dotted segments, two at least. */
export const TOPIC_KEY = new RegExp(`^${SEGMENT}(\\.${SEGMENT})+$`);
const STEP_NAME = new RegExp(`^${SEGMENT}$`);

/** Checks the steps of a saga when it is defined. */
class StepCheck {
  /** Whether a `waitFor` is missing or whole: an event topic, a key function, a timeout from 1. */
  private _isWait<D>(wait: SagaStep<D>['waitFor']): boolean {
    if (wait === undefined) {
      return true;
    }
    const { timeoutMs } = wait;
    return (
      typeof wait.event === 'string' &&
      TOPIC_KEY.test(wait.event) &&
      typeof wait.key === 'function' &&
      (timeoutMs === undefined || (Number.isSafeInteger(timeoutMs) && timeoutMs >= 1))
    );
  }

  /** The first optional field of a step that is wrong, or `undefined`. */
  private _wrongOptionOf<D>(
    step: SagaStep<D>,
    hasRun: boolean,
  ): 'awaitReply' | 'compensate' | 'timeoutMs' | 'isRetryable' | undefined {
    if (step.awaitReply !== undefined && (!hasRun || !this._isReplyWait(step.awaitReply))) {
      return 'awaitReply';
    }
    if (step.compensate !== undefined && typeof step.compensate !== 'function') {
      return 'compensate';
    }
    const { timeoutMs } = step;
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) {
      return 'timeoutMs';
    }
    return step.isRetryable !== undefined && typeof step.isRetryable !== 'function'
      ? 'isRetryable'
      : undefined;
  }

  /** A reply wait: an object with no timeout or a whole number of milliseconds from 1. */
  private _isReplyWait(wait: unknown): boolean {
    if (typeof wait !== 'object' || wait === null) {
      return false;
    }
    const { timeoutMs } = wait as { timeoutMs?: unknown };
    return (
      timeoutMs === undefined || (Number.isSafeInteger(timeoutMs) && (timeoutMs as number) >= 1)
    );
  }

  /**
   * Checks one step of a saga.
   * @throws {DeveloperError} `leyyo.flow.saga.invalid-step`, `leyyo.util.retry.invalid-options`.
   */
  check<D>(saga: string, step: SagaStep<D>, names: Set<string>): void {
    const fail = (
      field: 'name' | 'run' | 'waitFor' | 'awaitReply' | 'compensate' | 'timeoutMs' | 'isRetryable',
    ): never => {
      // The fix of each field is written here as it is, so leyyo/site's catalog reads every choice.
      throw new DeveloperError(
        'leyyo.flow.saga.invalid-step',
        `Invalid ${field} in a step of the saga ${saga}`,
        {
          saga,
          step: typeof step.name === 'string' ? step.name : undefined,
          field,
          hint: 'A run keeps the results of its steps by name and runs each step through its command.',
          fix:
            field === 'name'
              ? "Give the step a kebab-case name that no other step of the saga has, such as 'reserve-stock'."
              : field === 'run'
                ? 'Give run as a function of the data and the context that answers a command, or waitFor instead, never both.'
                : field === 'waitFor'
                  ? "Give waitFor as { event: 'velo.payments.transfer-received', key: (data) => data.orderId, timeoutMs? }, without run."
                  : field === 'awaitReply'
                    ? 'Give awaitReply as { timeoutMs? } on a step with run whose command goes through a queue with a reply.'
                    : field === 'compensate'
                      ? 'Give compensate as a function that answers a command, or leave it out.'
                      : field === 'timeoutMs'
                        ? 'Give timeoutMs as a whole number of milliseconds from 1, or leave it out.'
                        : 'Give isRetryable as a function of the error, or leave it out.',
        },
      );
    };
    if (typeof step.name !== 'string' || !STEP_NAME.test(step.name)) {
      fail('name');
    }
    if (names.has(step.name)) {
      fail('name');
    }
    names.add(step.name);
    const hasRun = typeof step.run === 'function';
    if (hasRun === (step.waitFor !== undefined) || !this._isWait(step.waitFor)) {
      fail(step.waitFor === undefined ? 'run' : 'waitFor');
    }
    const wrong = this._wrongOptionOf(step, hasRun);
    if (wrong !== undefined) {
      fail(wrong);
    }
    if (step.retry !== undefined) {
      retryTool.check(step.retry);
    }
  }
}

/**
 * The checker of the steps.
 * @internal
 */
export const stepCheck = new StepCheck();
