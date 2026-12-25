// The workflow of every saga, run in Temporal's deterministic sandbox: it imports only
// `@temporalio/workflow`, its own pieces and types. The worker bundles this file (`workflowsPath`).
import {
  allHandlersFinished,
  ApplicationFailure,
  CancellationScope,
  condition,
  log,
  patched,
  setHandler,
  upsertSearchAttributes,
  workflowInfo,
} from '@temporalio/workflow';
import {
  activitiesOf,
  closeUpdate,
  endActivities,
  ENDED_TRIES,
  endedUpdate,
  errorOf,
  eventSignal,
  notFailed,
  retryUpdate,
  SAGA_TIMEOUT,
  stateQuery,
  REPLY_EVENT,
  WAIT_TIMEOUT,
  waitKey,
} from './workflow-parts.ts';
import type {
  PlannedStep,
  SagaInput,
  StepCall,
  TemporalSagaError,
  TemporalSagaRun,
  TemporalSagaStatus,
} from './workflow-types.ts';

/** How many events a run keeps that no wait took yet. */
const INBOX_SIZE = 100;

/** A run of a saga inside its workflow: its state, its steps, its compensations. */
class SagaWorkflow {
  private readonly _id = workflowInfo().workflowId;
  private readonly _startedAt = workflowInfo().startTime.toISOString();
  private readonly _results: Record<string, unknown> = {};
  private readonly _done: PlannedStep[] = [];
  /** The compensations still to run, the next first; a failed one stays for a retry. */
  private _toUndo: PlannedStep[] = [];
  private readonly _deadline: number | undefined;
  /** Whether a step's try ends before what follows it; asked once, at the start of the run. */
  private readonly _hasEndedTries = patched(ENDED_TRIES);
  private _status: TemporalSagaStatus = 'running';
  private _error: TemporalSagaError | undefined;
  private _compensationError: TemporalSagaError | undefined;
  private _waiting: { event: string; key: string } | undefined;
  private _finishedAt: string | undefined;
  /** Whether the end of the run was handled (its metrics and end event); `result` waits for it. */
  private _isFinished = false;
  private _closed: { readonly at: string; readonly note?: string } | undefined;
  /** The events signalled, kept until a wait takes them: one may come before its wait. */
  private readonly _inbox: {
    readonly event: string;
    readonly key: string;
    readonly data: unknown;
  }[] = [];

  constructor(private readonly _input: SagaInput) {
    this._deadline = _input.timeoutMs === undefined ? undefined : Date.now() + _input.timeoutMs;
    setHandler(stateQuery, () => this.state());
    const events = new Set(
      _input.steps.flatMap((s) => [
        ...(s.event === undefined ? [] : [s.event]),
        ...(s.awaitsReply === true ? [REPLY_EVENT] : []),
      ]),
    );
    setHandler(eventSignal, (signal) => {
      // Only the events a wait of this saga takes are kept, at most INBOX_SIZE, the oldest dropped.
      if (!events.has(signal.event)) {
        log.info('an event no wait of the saga takes was dropped', {
          id: this._id,
          event: signal.event,
        });
        return;
      }
      this._inbox.push(signal);
      if (this._inbox.length > INBOX_SIZE) {
        const [dropped] = this._inbox.splice(0, 1);
        log.warn('an event of a saga run was dropped: too many waited', {
          id: this._id,
          event: dropped?.event,
          key: dropped?.key,
        });
      }
    });
    setHandler(endedUpdate, async () => {
      await condition(() => this._isEnded() && this._isFinished);
      return this.state();
    });
    setHandler(retryUpdate, () => this.retry(), {
      validator: () => {
        this._mustBeFailed();
      },
    });
    setHandler<TemporalSagaRun, [{ note?: string }], typeof closeUpdate>(
      closeUpdate,
      (closing) => Promise.resolve(this.close(closing.note)),
      {
        validator: () => {
          this._mustBeFailed();
        },
      },
    );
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
      startedAt: this._startedAt,
      ...(this._finishedAt === undefined ? {} : { finishedAt: this._finishedAt }),
      ...(this._closed === undefined ? {} : { closedAt: this._closed.at }),
      ...(this._closed?.note === undefined ? {} : { closeNote: this._closed.note }),
    };
  }

  /** The steps in order; answers whether every one was done. */
  async runSteps(): Promise<boolean> {
    for (const step of this._input.steps) {
      try {
        const left = this._deadline === undefined ? undefined : this._deadline - Date.now();
        if (this._hasEndedTries && left !== undefined && left <= 0) {
          // The step before ended past the saga's time; this one never starts.
          this._error = this._deadlineError(step);
          return false;
        }
        const work = (): Promise<unknown> => this._step(step, left);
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

  /** Undoes the steps done, in reverse order. */
  async compensate(): Promise<void> {
    this._toUndo = [...this._done].reverse().filter((s) => s.hasCompensate);
    await this._undo();
  }

  /** Ends the run: its time, its end event (tried a few times, never keeping it open). */
  async finish(): Promise<void> {
    this._finishedAt = new Date().toISOString();
    const ended = this.state();
    try {
      await endActivities().finished(ended, this._input.isolation);
    } catch (e) {
      log.error('the end of a saga run was not handled', {
        id: ended.id,
        saga: ended.saga,
        error: e instanceof Error ? e.message : 'unknown',
      });
    }
    this._isFinished = true;
  }

  /** Waits until the run is over for good: done, undone, or failed and closed by a person. */
  async settle(): Promise<void> {
    await condition(
      () =>
        this._status === 'completed' ||
        this._status === 'compensated' ||
        this._closed !== undefined,
    );
    await condition(allHandlersFinished);
  }

  /** Runs the compensations left of a failed run again, from the one that failed. */
  async retry(): Promise<TemporalSagaRun> {
    this._compensationError = undefined;
    this._isFinished = false;
    await this._undo();
    await this.finish();
    return this.state();
  }

  /** Closes a failed run as handled, with a note. */
  close(note: string | undefined): TemporalSagaRun {
    this._closed = { at: new Date().toISOString(), ...(note === undefined ? {} : { note }) };
    return this.state();
  }

  /** The compensations to run, the next first; the first that keeps failing stops them. */
  private async _undo(): Promise<void> {
    this._status = 'compensating';
    while (this._toUndo.length > 0) {
      const [step] = this._toUndo;
      if (step === undefined) {
        break;
      }
      try {
        await activitiesOf(step, this._hasEndedTries).compensateStep(this._callOf(step));
        this._toUndo.shift();
      } catch (e) {
        this._compensationError = errorOf(e, step.name).error;
        this._status = 'failed';
        return;
      }
    }
    this._status = 'compensated';
  }

  /** A step: its command, or its wait for an event with its key. */
  private async _step(step: PlannedStep, leftMs: number | undefined): Promise<unknown> {
    if (step.kind === 'run') {
      const result = await activitiesOf(step, this._hasEndedTries).runStep(
        this._callOf(step, leftMs),
      );
      return step.awaitsReply === true ? this._reply(step, result) : result;
    }
    const key = await activitiesOf(step, this._hasEndedTries).waitKey(this._callOf(step));
    return this._await(step, step.event ?? '', key, step.timeoutMs);
  }

  /**
   * Waits for the reply of a step's queued command, named by the job id it answered: its result,
   * or its refusal, thrown as a refusal (the steps before are undone, this one did nothing).
   */
  private async _reply(step: PlannedStep, jobId: unknown): Promise<unknown> {
    const key = typeof jobId === 'string' ? jobId : JSON.stringify(jobId);
    this._results[step.name] = key;
    const reply = (await this._await(step, REPLY_EVENT, key, step.replyTimeoutMs)) as {
      readonly result?: unknown;
      readonly error?: { readonly name: string; readonly message: string };
    } | null;
    if (reply?.error !== undefined) {
      throw ApplicationFailure.create({
        type: reply.error.name,
        message: reply.error.message,
        nonRetryable: true,
      });
    }
    return reply?.result ?? null;
  }

  /** Waits for the event with the key, at most `timeoutMs`; answers its data. */
  private async _await(
    step: PlannedStep,
    event: string,
    key: string,
    timeoutMs: number | undefined,
  ): Promise<unknown> {
    this._waiting = { event, key };
    this._status = 'waiting';
    this._search([`${event}|${key}`]);
    const indexOf = (): number => this._inbox.findIndex((i) => i.event === event && i.key === key);
    const isArrived = await condition(() => indexOf() >= 0, timeoutMs ?? '10000 days');
    this._waiting = undefined;
    this._status = 'running';
    this._search(null);
    if (!isArrived) {
      throw ApplicationFailure.create({
        type: WAIT_TIMEOUT,
        message: `The wait of ${step.name} timed out`,
      });
    }
    const [arrived] = this._inbox.splice(indexOf(), 1);
    return arrived?.data ?? null;
  }

  /** Sets or clears the wait in the search attribute, when the saga was prepared for it. */
  private _search(value: string[] | null): void {
    if (this._input.isSearchable === true) {
      upsertSearchAttributes([{ key: waitKey, value }]);
    }
  }

  /** Keeps the error of a failed step; one that failed at runtime may have done its work, so it is undone too. */
  private _fail(e: unknown, step: PlannedStep): void {
    const isDeadline = this._deadline !== undefined && Date.now() >= this._deadline;
    const failure = isDeadline
      ? { error: this._deadlineError(step), isRefusal: false }
      : errorOf(e, step.name);
    this._error = failure.error;
    if (this._waiting !== undefined) {
      this._waiting = undefined;
      this._search(null);
    }
    if (!failure.isRefusal && step.kind === 'run') {
      this._done.push(step);
    }
  }

  private _deadlineError(step: PlannedStep): TemporalSagaError {
    return { step: step.name, name: SAGA_TIMEOUT, message: 'The saga ran past its time' };
  }

  private _isEnded(): boolean {
    return (
      this._status === 'completed' || this._status === 'compensated' || this._status === 'failed'
    );
  }

  /** Refuses a retry or a close of a run that is not failed, or is closed. */
  private _mustBeFailed(): void {
    if (this._status !== 'failed' || this._closed !== undefined) {
      throw notFailed(this.state());
    }
  }

  private _callOf(step: PlannedStep, leftMs?: number): StepCall {
    return {
      saga: this._input.saga,
      runId: this._id,
      data: this._input.data,
      step: step.name,
      results: { ...this._results },
      ...(this._input.isolation === undefined ? {} : { isolation: this._input.isolation }),
      ...(!this._hasEndedTries || step.timeoutMs === undefined
        ? {}
        : { timeoutMs: step.timeoutMs }),
      ...(!this._hasEndedTries || leftMs === undefined ? {} : { leftMs }),
    };
  }
}

/**
 * Runs a saga: its steps in order, then, after a failure, the compensations in reverse. A run
 * whose compensation keeps failing stays open as `failed` until a person tries it again
 * (`retryUpdate`) or closes it (`closeUpdate`).
 */
export async function leyyoSaga(input: SagaInput): Promise<TemporalSagaRun> {
  const run = new SagaWorkflow(input);
  if (!(await run.runSteps())) {
    await run.compensate();
  }
  await run.finish();
  await run.settle();
  return run.state();
}
