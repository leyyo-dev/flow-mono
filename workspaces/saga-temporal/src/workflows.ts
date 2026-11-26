// The workflow of every saga, run in Temporal's deterministic sandbox: it imports only
// `@temporalio/workflow` and types. The worker bundles this file (`workflowsPath`).
import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  condition,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import type { SagaActivities } from './saga-activities.ts';
import type {
  PlannedStep,
  SagaInput,
  TemporalSagaError,
  TemporalSagaRun,
  TemporalSagaStatus,
} from './workflow-types.ts';

/** Asks a run where it is. */
export const stateQuery = defineQuery<TemporalSagaRun>('leyyo.flow.saga.state');
/** Ends the wait of a run for an event (`temporalSagas.signal`). */
export const eventSignal =
  defineSignal<[{ event: string; data: unknown }]>('leyyo.flow.saga.event');

const MINUTE = 60_000;
const WAIT_TIMEOUT = 'leyyo.flow.saga.SagaWaitTimeoutError';
const SAGA_TIMEOUT = 'leyyo.flow.saga.SagaTimeoutError';

/** The activities of a step, with its own timeout and retry. */
function activitiesOf(step: PlannedStep): SagaActivities {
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

/** The error of a failure: the FQN and message an activity gave, and whether it was a refusal. */
function errorOf(e: unknown, step: string): { error: TemporalSagaError; isRefusal: boolean } {
  const cause = e instanceof ActivityFailure ? e.cause : e;
  if (cause instanceof ApplicationFailure) {
    return {
      error: { step, name: cause.type ?? 'Error', message: cause.message },
      isRefusal: cause.nonRetryable === true,
    };
  }
  const message = e instanceof Error ? e.message : String(e);
  return { error: { step, name: 'Error', message }, isRefusal: false };
}

/** A run of a saga inside its workflow: its state, its steps, its compensations. */
class SagaWorkflow {
  private readonly _id = workflowInfo().workflowId;
  private readonly _results: Record<string, unknown> = {};
  private readonly _done: PlannedStep[] = [];
  private readonly _deadline: number | undefined;
  private _status: TemporalSagaStatus = 'running';
  private _error: TemporalSagaError | undefined;
  private _compensationError: TemporalSagaError | undefined;
  private _waiting: { event: string; key: string } | undefined;
  private _arrived: { readonly data: unknown } | undefined;

  constructor(private readonly _input: SagaInput) {
    this._deadline = _input.timeoutMs === undefined ? undefined : Date.now() + _input.timeoutMs;
    setHandler(stateQuery, () => this.state());
    setHandler(eventSignal, ({ event, data }) => {
      if (this._waiting?.event === event && this._arrived === undefined) {
        this._arrived = { data };
      }
    });
  }

  /** The run as it is now. */
  state(): TemporalSagaRun {
    return {
      id: this._id,
      saga: this._input.saga,
      status: this._status,
      results: { ...this._results },
      ...(this._error === undefined ? {} : { error: this._error }),
      ...(this._compensationError === undefined
        ? {}
        : { compensationError: this._compensationError }),
      ...(this._waiting === undefined ? {} : { waiting: this._waiting }),
    };
  }

  /** The steps in order; answers whether every one was done. */
  async runSteps(): Promise<boolean> {
    for (const step of this._input.steps) {
      try {
        const left = this._deadline === undefined ? undefined : this._deadline - Date.now();
        const work = (): Promise<unknown> => this._step(step);
        const result =
          left === undefined
            ? await work()
            : await CancellationScope.withTimeout(Math.max(1, left), work);
        this._results[step.name] = result ?? null;
        this._done.push(step);
      } catch (e) {
        this._fail(e, step);
        return false;
      }
    }
    this._status = 'completed';
    return true;
  }

  /** The compensations of the steps done, in reverse order; the first that keeps failing stops them. */
  async compensate(): Promise<void> {
    this._status = 'compensating';
    for (const step of [...this._done].reverse()) {
      if (!step.hasCompensate) {
        continue;
      }
      try {
        await activitiesOf(step).compensateStep(this._callOf(step));
      } catch (e) {
        this._compensationError = errorOf(e, step.name).error;
        break;
      }
    }
    this._status = this._compensationError === undefined ? 'compensated' : 'failed';
  }

  /** A step: its command, or its wait for an event. */
  private async _step(step: PlannedStep): Promise<unknown> {
    if (step.kind === 'run') {
      return activitiesOf(step).runStep(this._callOf(step));
    }
    const key = await activitiesOf(step).waitKey(this._callOf(step));
    this._waiting = { event: step.event ?? '', key };
    this._status = 'waiting';
    this._arrived = undefined;
    const isArrived = await condition(
      () => this._arrived !== undefined,
      step.timeoutMs ?? '10000 days',
    );
    this._waiting = undefined;
    this._status = 'running';
    const arrived = this._arrived as { readonly data: unknown } | undefined;
    if (!isArrived || arrived === undefined) {
      throw ApplicationFailure.create({
        type: WAIT_TIMEOUT,
        message: `The wait of ${step.name} timed out`,
      });
    }
    return arrived.data;
  }

  /** Keeps the error of a failed step; one that failed at runtime may have done its work, so it is undone too. */
  private _fail(e: unknown, step: PlannedStep): void {
    const isDeadline = this._deadline !== undefined && Date.now() >= this._deadline;
    const failure = isDeadline
      ? {
          error: { step: step.name, name: SAGA_TIMEOUT, message: 'The saga ran past its time' },
          isRefusal: false,
        }
      : errorOf(e, step.name);
    this._error = failure.error;
    this._waiting = undefined;
    if (!failure.isRefusal && step.kind === 'run') {
      this._done.push(step);
    }
  }

  private _callOf(step: PlannedStep): {
    saga: string;
    runId: string;
    data: unknown;
    step: string;
    results: Record<string, unknown>;
  } {
    return {
      saga: this._input.saga,
      runId: this._id,
      data: this._input.data,
      step: step.name,
      results: { ...this._results },
    };
  }
}

/** Runs a saga: its steps in order, then, after a failure, the compensations in reverse. */
export async function leyyoSaga(input: SagaInput): Promise<TemporalSagaRun> {
  const run = new SagaWorkflow(input);
  if (!(await run.runSteps())) {
    await run.compensate();
  }
  const ended = run.state();
  await proxyActivities<SagaActivities>({ startToCloseTimeout: MINUTE }).finished(ended);
  return ended;
}
