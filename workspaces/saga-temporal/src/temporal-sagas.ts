import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DeveloperError, settings } from '@leyyo/core';
import { sagaIsolation, SagaSettings, type Saga, type SagaStep } from '@leyyo/flow-saga';
import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import { Worker, type NativeConnection } from '@temporalio/worker';
import { SagaActivitiesImpl, type SagaEndHandler } from './saga-activities.ts';
import { ReplyNotTakenError } from './errors/reply-not-taken.error.ts';
import { REPLY_EVENT, TemporalRuns } from './temporal-runs.ts';
import type { PlannedStep, SagaInput, TemporalSagaRun } from './workflow-types.ts';

const TASK_QUEUE = 'leyyo-sagas';
const WORKFLOW = 'leyyoSaga';

/** The reply of a queued command, as `reply` takes it (`CqrsQueueReply` of `@leyyo/cqrs-queue`). */
export interface TemporalSagaReply {
  /** The id of the job the command was sent as. */
  readonly jobId: string;
  /** What the handler returned. */
  readonly result?: unknown;
  /** The refusal of the handler: the FQN of its class and its message. */
  readonly error?: { readonly name: string; readonly message: string };
}

/** What the process gives the sagas on Temporal. */
export interface TemporalSagaParts {
  /** The client of the application's Temporal namespace. */
  readonly client: Client;
  /** The task queue of the sagas' workflows and activities; `leyyo-sagas` by default. */
  readonly taskQueue?: string;
  /** What the end of a run does (its end event); only a log line by default. */
  readonly onEnd?: SagaEndHandler;
}

/**
 * Sagas of `@leyyo/flow-saga` run on Temporal: the same definitions (`sagas.define`), the state,
 * the retries, the waits and the deadlines kept by Temporal.
 *
 * A run keeps the isolation values (the tenant) of the call that starts it: its steps, its
 * compensations and its end run in them. A call of a tenant reaches only the runs of that tenant;
 * another one is missing for it (`RecordNotFoundError`). A call without a tenant (a job, the
 * system) reaches every run.
 */
export interface TemporalSagas {
  /** Attaches the client; call it before `start`. */
  use(parts: TemporalSagaParts): void;
  /**
   * Starts a run of a saga and answers it as it starts. A run with the id, running or ended,
   * answers as it is and never starts again (Temporal's ids are never reused here).
   * @throws {DeveloperError} `leyyo.flow.temporal.no-client` before `use`;
   * `leyyo.flow.temporal.id-taken` for the id of a run of another saga or another tenant.
   */
  start<D extends object>(
    saga: Saga<D>,
    data: D,
    options?: { readonly id?: string },
  ): Promise<TemporalSagaRun>;
  /**
   * Waits until the run ended (completed, compensated or failed) and answers it; a failed run
   * stays open on Temporal until it is closed or undone by `retryCompensation`.
   */
  result(id: string): Promise<TemporalSagaRun>;
  /**
   * Tries the compensation of a `failed` run again, from the step where it stopped; answers the
   * run as it ended.
   * @throws {SagaRunNotFailedError} for a run that is not failed, or is closed.
   */
  retryCompensation(id: string): Promise<TemporalSagaRun>;
  /**
   * Closes a `failed` run as handled by a person (`closedAt`, an optional note); it stays failed
   * and its workflow ends.
   * @throws {SagaRunNotFailedError} for a run that is not failed, or is closed.
   */
  close(id: string, note?: string): Promise<TemporalSagaRun>;
  /**
   * Registers the search attribute `LeyyoSagaWait` (a keyword list) in the client's namespace, so
   * the runs started from now on can be found by the event and key they wait for
   * (`signalWaiting`); call it at start, after `use`.
   */
  prepare(): Promise<void>;
  /**
   * Hands the event to every running run that waits for it with the key, found through Temporal's
   * visibility (eventually consistent: a wait of the last moments may be missed); answers how
   * many. A tenant's call reaches the runs of that tenant only, like `sagas.signal`.
   * @throws {DeveloperError} `leyyo.flow.temporal.not-prepared` without `prepare`.
   */
  signalWaiting(event: string, key: string, data?: unknown): Promise<number>;
  /**
   * Hands the reply of a queued command (`CqrsQueueReply` of `@leyyo/cqrs-queue`) to the run
   * whose step waits for it (`awaitReply`), found by its job id like `signalWaiting`:
   * `cqrsQueueReplies('payments.replies', (reply) => temporalSagas.reply(reply))`. A run is found
   * through visibility, which follows its wait a moment later (and the run may not wait yet): when
   * none is found it throws, so the reply queue tries the reply again.
   * @throws {DeveloperError} `leyyo.flow.temporal.not-prepared` without `prepare`.
   * @throws {ReplyNotTakenError} (503) when no run waits for the reply yet.
   */
  reply(reply: TemporalSagaReply): Promise<number>;
  /** A run as it is now (its status, results, wait). */
  find(id: string): Promise<TemporalSagaRun>;
  /**
   * Hands a run an event with its correlation key; the data is the result of the waiting step
   * whose event and key match. One sent before the run reaches its wait is kept until then.
   */
  signal(id: string, event: string, key: string, data?: unknown): Promise<void>;
  /**
   * A worker of the sagas defined in this process, on the task queue, in the client's namespace
   * unless one is given; the caller runs it (`worker.run()`) and shuts it down
   * (`worker.shutdown()`).
   */
  worker(options: {
    readonly connection: NativeConnection;
    readonly namespace?: string;
    readonly taskQueue?: string;
  }): Promise<Worker>;
}

class TemporalSagasImpl implements TemporalSagas {
  private _parts: TemporalSagaParts | undefined;
  private readonly _runs = new TemporalRuns(() => this._partsOf().client);

  use(parts: TemporalSagaParts): void {
    this._parts = parts;
  }

  async start<D extends object>(
    saga: Saga<D>,
    data: D,
    options: { readonly id?: string } = {},
  ): Promise<TemporalSagaRun> {
    const { client, taskQueue } = this._partsOf();
    const id = options.id ?? randomUUID();
    const isolation = sagaIsolation.capture();
    const input: SagaInput = {
      saga: saga.fqn,
      data,
      steps: this._plan(saga),
      ...(saga.spec.timeoutMs === undefined ? {} : { timeoutMs: saga.spec.timeoutMs }),
      ...(this._runs.isSearchable ? { isSearchable: true } : {}),
      ...(isolation === undefined ? {} : { isolation }),
    };
    let started: Awaited<ReturnType<typeof client.workflow.start>>;
    try {
      started = await client.workflow.start(WORKFLOW, {
        taskQueue: taskQueue ?? TASK_QUEUE,
        workflowId: id,
        args: [input],
        memo: { saga: saga.fqn, ...(isolation === undefined ? {} : { isolation }) },
        // A run that ended keeps its id: a start sent again must never do its work again.
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      });
    } catch (e) {
      if (!(e instanceof WorkflowExecutionAlreadyStartedError)) {
        throw e;
      }
      return this._runs.existing(id, saga.fqn);
    }
    // The start time is Temporal's, as in every later answer of the run.
    const described = await started.describe();
    return {
      id,
      saga: saga.fqn,
      status: 'running',
      results: {},
      startedAt: described.startTime.toISOString(),
    };
  }

  result(id: string): Promise<TemporalSagaRun> {
    return this._runs.ended(id);
  }

  retryCompensation(id: string): Promise<TemporalSagaRun> {
    return this._runs.retryCompensation(id);
  }

  close(id: string, note?: string): Promise<TemporalSagaRun> {
    return this._runs.close(id, note);
  }

  prepare(): Promise<void> {
    return this._runs.prepare();
  }

  signalWaiting(event: string, key: string, data: unknown = null): Promise<number> {
    return this._runs.signalWaiting(event, key, data);
  }

  async reply(reply: TemporalSagaReply): Promise<number> {
    const count = await this._runs.signalWaiting(REPLY_EVENT, reply.jobId, reply);
    if (count === 0) {
      // The run may not wait yet, or visibility lags: the reply queue tries the reply again.
      throw new ReplyNotTakenError({ jobId: reply.jobId });
    }
    return count;
  }

  find(id: string): Promise<TemporalSagaRun> {
    return this._runs.state(id);
  }

  async signal(id: string, event: string, key: string, data: unknown = null): Promise<void> {
    await this._runs.signal(id, event, key, data);
  }

  worker(options: {
    readonly connection: NativeConnection;
    readonly namespace?: string;
    readonly taskQueue?: string;
  }): Promise<Worker> {
    const isSource = import.meta.url.endsWith('.ts');
    return Worker.create({
      connection: options.connection,
      namespace: options.namespace ?? this._parts?.client.options.namespace ?? 'default',
      taskQueue: options.taskQueue ?? this._parts?.taskQueue ?? TASK_QUEUE,
      workflowsPath: fileURLToPath(
        new URL(isSource ? './workflows.ts' : './workflows.js', import.meta.url),
      ),
      activities: { ...this._activities() },
    });
  }

  /** The activities as Temporal registers them: functions by name. */
  private _activities(): Record<string, (arg: never, isolation?: never) => Promise<unknown>> {
    const impl = new SagaActivitiesImpl(this._parts?.onEnd);
    return {
      runStep: (call) => impl.runStep(call),
      compensateStep: (call) => impl.compensateStep(call),
      waitKey: (call) => impl.waitKey(call),
      finished: (run, isolation) => impl.finished(run, isolation),
    };
  }

  /** The steps as the workflow runs them, with the retry of the step or of the settings. */
  private _plan<D extends object>(saga: Saga<D>): PlannedStep[] {
    const s = settings.get(SagaSettings);
    return saga.spec.steps.map((step) => ({
      name: step.name,
      kind: step.waitFor === undefined ? 'run' : 'wait',
      hasCompensate: step.compensate !== undefined,
      ...(step.waitFor === undefined ? {} : { event: step.waitFor.event }),
      // A wait is bound by its own timeoutMs only, a step's try by the step's.
      ...this._timeoutOf(step),
      ...(step.awaitReply === undefined
        ? {}
        : {
            awaitsReply: true,
            ...(step.awaitReply.timeoutMs === undefined
              ? {}
              : { replyTimeoutMs: step.awaitReply.timeoutMs }),
          }),
      retry: {
        times: step.retry?.times ?? s.retryTimes,
        delayMs: step.retry?.delayMs ?? s.retryDelayMs,
        maxDelayMs: step.retry?.maxDelayMs ?? s.retryMaxDelayMs,
      },
    }));
  }

  private _timeoutOf<D extends object>(step: SagaStep<D>): { timeoutMs?: number } {
    const timeoutMs = step.waitFor === undefined ? step.timeoutMs : step.waitFor.timeoutMs;
    return timeoutMs === undefined ? {} : { timeoutMs };
  }

  private _partsOf(): TemporalSagaParts {
    if (this._parts === undefined) {
      throw new DeveloperError(
        'leyyo.flow.temporal.no-client',
        'The sagas on Temporal have no client; call temporalSagas.use({ client }) first',
        {},
      );
    }
    return this._parts;
  }
}

/** Sagas on Temporal: `temporalSagas.start(placeOrder, data)`. */
export const temporalSagas: TemporalSagas = new TemporalSagasImpl();
