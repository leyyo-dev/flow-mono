import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DeveloperError, settings } from '@leyyo/core';
import { SagaSettings, type Saga } from '@leyyo/flow-saga';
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
   * Starts a run of a saga; a run with the id answers as it is. Answers the run as it starts.
   * @throws {DeveloperError} `leyyo.flow.temporal.no-client` before `use`.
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
  /** Ends the wait of a run for the event; the data is the step's result. */
  signal(id: string, event: string, data?: unknown): Promise<void>;
  /**
   * A worker of the sagas defined in this process, on the task queue; the caller runs it
   * (`worker.run()`) and shuts it down (`worker.shutdown()`).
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
      });
    } catch (e) {
      if (!(e instanceof WorkflowExecutionAlreadyStartedError)) {
        throw e;
      }
    }
    return { id, saga: saga.fqn, status: 'running', results: {} };
  }

  result(id: string): Promise<TemporalSagaRun> {
    return this._partsOf().client.workflow.getHandle(id).result() as Promise<TemporalSagaRun>;
  }

  find(id: string): Promise<TemporalSagaRun> {
    return this._partsOf().client.workflow.getHandle(id).query<TemporalSagaRun>(STATE);
  }

  async signal(id: string, event: string, data: unknown = null): Promise<void> {
    await this._partsOf().client.workflow.getHandle(id).signal(EVENT, { event, data });
  }

  worker(options: {
    readonly connection: NativeConnection;
    readonly namespace?: string;
    readonly taskQueue?: string;
  }): Promise<Worker> {
    const isSource = import.meta.url.endsWith('.ts');
    return Worker.create({
      connection: options.connection,
      namespace: options.namespace ?? 'default',
      taskQueue: options.taskQueue ?? this._parts?.taskQueue ?? TASK_QUEUE,
      workflowsPath: fileURLToPath(
        new URL(isSource ? './workflows.ts' : './workflows.js', import.meta.url),
      ),
      activities: { ...this._activities() },
    });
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
      ...((step.waitFor?.timeoutMs ?? step.timeoutMs) === undefined
        ? {}
        : { timeoutMs: step.waitFor?.timeoutMs ?? step.timeoutMs }),
      retry: {
        times: step.retry?.times ?? s.retryTimes,
        delayMs: step.retry?.delayMs ?? s.retryDelayMs,
        maxDelayMs: step.retry?.maxDelayMs ?? s.retryMaxDelayMs,
      },
    }));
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
