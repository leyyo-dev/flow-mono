// The pieces of the workflow; like it, run in Temporal's sandbox: only `@temporalio/workflow`,
// `@temporalio/common` and types.
import { defineSearchAttributeKey } from '@temporalio/common';
import {
  ActivityFailure,
  ApplicationFailure,
  defineQuery,
  defineSignal,
  defineUpdate,
  proxyActivities,
  TimeoutFailure,
} from '@temporalio/workflow';
import type { SagaActivities } from './saga-activities.ts';
import type { PlannedStep, TemporalSagaError, TemporalSagaRun } from './workflow-types.ts';

/** Asks a run where it is. */
export const stateQuery = defineQuery<TemporalSagaRun>('leyyo.flow.saga.state');
/** Hands a run an event with its key (`temporalSagas.signal`). */
export const eventSignal =
  defineSignal<[{ event: string; key: string; data: unknown }]>('leyyo.flow.saga.event');
/** Answers when the run ended: completed, compensated or failed (`temporalSagas.result`). */
export const endedUpdate = defineUpdate<TemporalSagaRun>('leyyo.flow.saga.ended');
/** Tries the compensation of a failed run again (`temporalSagas.retryCompensation`). */
export const retryUpdate = defineUpdate<TemporalSagaRun>('leyyo.flow.saga.retry-compensation');
/** Closes a failed run as handled (`temporalSagas.close`). */
export const closeUpdate = defineUpdate<TemporalSagaRun, [{ note?: string }]>(
  'leyyo.flow.saga.close',
);
/** The waits of the runs as `{event}|{key}`, so a signal by event and key finds its runs. */
export const waitKey = defineSearchAttributeKey('LeyyoSagaWait', 'KEYWORD_LIST');

/** The time limit of an activity without its own `timeoutMs`. */
const MINUTE = 60_000;
/** The error of a wait that timed out (`SagaWaitTimeoutError` of `@leyyo/flow-saga`). */
export const WAIT_TIMEOUT = 'leyyo.flow.saga.SagaWaitTimeoutError';
/** The error of a run past the saga's `timeoutMs` (`SagaTimeoutError`). */
export const SAGA_TIMEOUT = 'leyyo.flow.saga.SagaTimeoutError';
/** The refusal of an operation for a failed run (`SagaRunNotFailedError`). */
const NOT_FAILED = 'leyyo.flow.saga.SagaRunNotFailedError';
/** The error of a try past the step's `timeoutMs` (`SagaStepTimeoutError`). */
const STEP_TIMEOUT = 'leyyo.flow.saga.SagaStepTimeoutError';
/** How many times the end of a run is tried. */
const END_TRIES = 5;
/** The event of the replies of queued commands (`temporalSagas.reply`), keyed by the job id. */
export const REPLY_EVENT = 'leyyo.cqrs.reply';

/** The activities of a step, with its own timeout and retry. */
export function activitiesOf(step: PlannedStep): SagaActivities {
  const { times, delayMs, maxDelayMs } = step.retry;
  return proxyActivities<SagaActivities>({
    startToCloseTimeout: step.timeoutMs ?? MINUTE,
    retry: {
      maximumAttempts: times + 1,
      initialInterval: Math.max(1, delayMs),
      maximumInterval: Math.max(1, maxDelayMs, delayMs),
      backoffCoefficient: 2,
    },
  });
}

/** The activities of the end of a run, tried a few times. */
export function endActivities(): SagaActivities {
  return proxyActivities<SagaActivities>({
    startToCloseTimeout: MINUTE,
    retry: { maximumAttempts: END_TRIES, initialInterval: 200, backoffCoefficient: 2 },
  });
}

/** The error of a failure: the FQN and message an activity gave, and whether it was a refusal. */
export function errorOf(
  e: unknown,
  step: string,
): { error: TemporalSagaError; isRefusal: boolean } {
  const cause = e instanceof ActivityFailure ? e.cause : e;
  if (cause instanceof TimeoutFailure) {
    // A try past the step's timeoutMs: a runtime failure, as on the entity store.
    return {
      error: {
        step,
        name: STEP_TIMEOUT,
        message: `A try of ${step} took longer than its timeoutMs`,
      },
      isRefusal: false,
    };
  }
  if (cause instanceof ApplicationFailure) {
    return {
      error: { step, name: cause.type ?? 'Error', message: cause.message },
      isRefusal: cause.nonRetryable === true,
    };
  }
  const message = e instanceof Error ? e.message : String(e);
  return { error: { step, name: 'Error', message }, isRefusal: false };
}

/** The refusal of an operation for a failed run asked of a run that is not failed, or closed. */
export function notFailed(run: TemporalSagaRun): ApplicationFailure {
  const status = run.closedAt === undefined ? run.status : 'closed';
  return ApplicationFailure.create({
    type: NOT_FAILED,
    message: `The run ${run.id} of the saga ${run.saga} is ${status}, not failed`,
    nonRetryable: true,
    details: [{ id: run.id, saga: run.saga, status }],
  });
}
