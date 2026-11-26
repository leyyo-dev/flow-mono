import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DeveloperError, settings } from '@leyyo/core';
import { SagaSettings, type Saga, type SagaStep } from '@leyyo/flow-saga';
import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import { Worker, type NativeConnection } from '@temporalio/worker';
import { SagaActivitiesImpl, type SagaEndHandler } from './saga-activities.ts';
import type { PlannedStep, SagaInput, TemporalSagaRun } from './workflow-types.ts';

const TASK_QUEUE = 'leyyo-sagas';
const WORKFLOW = 'leyyoSaga';
const STATE = 'leyyo.flow.saga.state';
const EVENT = 'leyyo.flow.saga.event';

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
 */
export interface TemporalSagas {
  /** Attaches the client; call it before `start`. */
  use(parts: TemporalSagaParts): void;
  /**
   * Starts a run of a saga and answers it as it starts. A run with the id, running or ended,
   * answers as it is and never starts again (Temporal's ids are never reused here).
   * @throws {DeveloperError} `leyyo.flow.temporal.no-client` before `use`;
   * `leyyo.flow.temporal.id-taken` for the id of a run of another saga.
   */
  start<D extends object>(
    saga: Saga<D>,
    data: D,
    options?: { readonly id?: string },
  ): Promise<TemporalSagaRun>;
  /** Waits for the end of a run and answers it. */
  result(id: string): Promise<TemporalSagaRun>;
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
    const input: SagaInput = {
      saga: saga.fqn,
      data,
      steps: this._plan(saga),
      ...(saga.spec.timeoutMs === undefined ? {} : { timeoutMs: saga.spec.timeoutMs }),
    };
    try {
      await client.workflow.start(WORKFLOW, {
        taskQueue: taskQueue ?? TASK_QUEUE,
        workflowId: id,
        args: [input],
        memo: { saga: saga.fqn },
        // A run that ended keeps its id: a start sent again must never do its work again.
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      });
    } catch (e) {
      if (!(e instanceof WorkflowExecutionAlreadyStartedError)) {
        throw e;
      }
      return this._existing(id, saga.fqn);
    }
    return { id, saga: saga.fqn, status: 'running', results: {} };
  }

  result(id: string): Promise<TemporalSagaRun> {
    return this._partsOf().client.workflow.getHandle(id).result() as Promise<TemporalSagaRun>;
  }

  find(id: string): Promise<TemporalSagaRun> {
    return this._partsOf().client.workflow.getHandle(id).query<TemporalSagaRun>(STATE);
  }

  async signal(id: string, event: string, key: string, data: unknown = null): Promise<void> {
    await this._partsOf().client.workflow.getHandle(id).signal(EVENT, { event, key, data });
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

  /** The run that holds the id: as it is now, or as it ended; one of another saga is refused. */
  private async _existing(id: string, fqn: string): Promise<TemporalSagaRun> {
    const handle = this._partsOf().client.workflow.getHandle(id);
    const described = await handle.describe();
    const taken = described.memo?.['saga'];
    if (taken !== fqn) {
      throw new DeveloperError(
        'leyyo.flow.temporal.id-taken',
        `The id ${id} is a run of ${String(taken)}, not of ${fqn}`,
        { id, saga: fqn },
      );
    }
    return described.status.name === 'RUNNING'
      ? handle.query<TemporalSagaRun>(STATE)
      : (handle.result() as Promise<TemporalSagaRun>);
  }

  /** The activities as Temporal registers them: functions by name. */
  private _activities(): Record<string, (arg: never) => Promise<unknown>> {
    const impl = new SagaActivitiesImpl(this._parts?.onEnd);
    return {
      runStep: (call) => impl.runStep(call),
      compensateStep: (call) => impl.compensateStep(call),
      waitKey: (call) => impl.waitKey(call),
      finished: (run) => impl.finished(run),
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
