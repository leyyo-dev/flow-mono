// The pieces of the workflow; like it, run in Temporal's sandbox: only `@temporalio/workflow`,
// `@temporalio/common` and types.
import { defineSearchAttributeKey } from '@temporalio/common';
import {
  ActivityFailure,
  type ActivityOptions,
  ApplicationFailure,
  defineQuery,
  defineSignal,
  defineUpdate,
  proxyActivities,
  TimeoutFailure,
} from '@temporalio/workflow';
import type { SagaActivities } from './saga-activities.ts';
import { HEARTBEAT_TIMEOUT_MS, SETTLE_MS } from './step-limits.ts';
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

/** The time limit of the activities that send no command, and of every one before `ENDED_TRIES`. */
const MINUTE = 60_000;
/** The time limit of a command without a `timeoutMs`: none, but Temporal asks for one. */
const NO_LIMIT = '10000 days';
/** What Temporal gives a try beyond its limit and `SETTLE_MS`, so the try ends by itself. */
const MARGIN_MS = 10_000;
/**
 * The patch of the runs started since the tries end before what follows them; a run started
 * earlier keeps the way it began, or its history would not replay.
 */
export const ENDED_TRIES = 'leyyo.flow.saga.ended-tries';
/** The error of a wait that timed out (`SagaWaitTimeoutError` of `@leyyo/flow-saga`). */
export const WAIT_TIMEOUT = 'leyyo.flow.saga.SagaWaitTimeoutError';
/** The error of a run past the saga's `timeoutMs` (`SagaTimeoutError`). */
export const SAGA_TIMEOUT = 'leyyo.flow.saga.SagaTimeoutError';
/** The refusal of an operation for a failed run (`SagaRunNotFailedError`). */
const NOT_FAILED = 'leyyo.flow.saga.SagaRunNotFailedError';
/** The error of a try past the step's `timeoutMs` (`SagaStepTimeoutError`). */
const STEP_TIMEOUT = 'leyyo.flow.saga.SagaStepTimeoutError';
/**
 * The error of a result the run cannot keep (`SagaResultError`): never tried again, as the command
 * did its work, and for the same reason no refusal, so the step is undone.
 */
const RESULT_ERROR = 'leyyo.flow.saga.SagaResultError';
/** How many times the end of a run is tried. */
const END_TRIES = 5;
/** The event of the replies of queued commands (`temporalSagas.reply`), keyed by the job id. */
export const REPLY_EVENT = 'leyyo.cqrs.reply';

/**
 * The time options of a step's command: the try itself keeps the step's `timeoutMs` and tells
 * Temporal that it is alive; a cancelled one (the saga ran past its time) is waited for.
 */
function endedTries(step: PlannedStep): ActivityOptions {
  const { timeoutMs } = step;
  return {
    startToCloseTimeout: timeoutMs === undefined ? NO_LIMIT : timeoutMs + SETTLE_MS + MARGIN_MS,
    heartbeatTimeout: HEARTBEAT_TIMEOUT_MS,
    cancellationType: 'WAIT_CANCELLATION_COMPLETED',
  };
}

/** The activities of a step, with its own timeout and retry. */
export function activitiesOf(step: PlannedStep, hasEndedTries: boolean): SagaActivities {
  const { times, delayMs, maxDelayMs } = step.retry;
  return proxyActivities<SagaActivities>({
    ...(hasEndedTries && step.kind === 'run'
      ? endedTries(step)
      : { startToCloseTimeout: step.timeoutMs ?? MINUTE }),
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
    // A try past its time, or whose worker went silent: a runtime failure, as on the record store.
    return {
      error: {
        step,
        name: STEP_TIMEOUT,
        message:
          cause.timeoutType === 'HEARTBEAT'
            ? `The worker of a try of ${step} stopped answering`
            : `A try of ${step} took longer than its timeoutMs`,
      },
      isRefusal: false,
    };
  }
  if (cause instanceof ApplicationFailure) {
    return {
      error: { step, name: cause.type ?? 'Error', message: cause.message },
      isRefusal: cause.nonRetryable === true && cause.type !== RESULT_ERROR,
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
