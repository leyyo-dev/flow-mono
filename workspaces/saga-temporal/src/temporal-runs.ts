import { DeveloperError, getFqn } from '@leyyo/core';
import { sagaIsolation, SagaRunNotFailedError } from '@leyyo/flow-saga';
import {
  WorkflowNotFoundError,
  WorkflowUpdateFailedError,
  type Client,
  type WorkflowExecutionDescription,
  type WorkflowHandle,
} from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import proto from '@temporalio/proto';
import { WorkflowClosedError } from './errors/workflow-closed.error.ts';
import type { TemporalSagaRun } from './workflow-types.ts';

// @temporalio/proto is CommonJS: its namespaces come from the default export.
const { temporal } = proto;
const ENDED = 'leyyo.flow.saga.ended';
const STATE = 'leyyo.flow.saga.state';
const RETRY = 'leyyo.flow.saga.retry-compensation';
const CLOSE = 'leyyo.flow.saga.close';
const EVENT = 'leyyo.flow.saga.event';
/** The event of the replies of queued commands, keyed by the job id. */
export const REPLY_EVENT = 'leyyo.cqrs.reply';
const NOT_FAILED = 'leyyo.flow.saga.SagaRunNotFailedError';
/** The search attribute of the waits, `{event}|{key}`. */
const WAIT_ATTRIBUTE = 'LeyyoSagaWait';
/** gRPC `ALREADY_EXISTS`. */
const ALREADY_EXISTS = 6;

/**
 * The operations on runs that go through Temporal's updates and visibility: the end of a run, the
 * failed runs a person handles, and the waits found by their event and key.
 * @internal
 */
export class TemporalRuns {
  private _isSearchable = false;

  constructor(private readonly _clientOf: () => Client) {}

  /** Whether `prepare` registered the search attribute, so new runs are searchable. */
  get isSearchable(): boolean {
    return this._isSearchable;
  }

  /** Waits until the run ended (completed, compensated, failed) and answers it. */
  async ended(id: string): Promise<TemporalSagaRun> {
    const { handle, described } = await this._own(id);
    if (described.status.name !== 'RUNNING') {
      return this._closedRun(handle, described);
    }
    return handle.executeUpdate<TemporalSagaRun, []>(ENDED);
  }

  /**
   * The run that holds an id a start asked for: as it is now, or as it ended. A run of another
   * saga is refused; a run started before 0.1.2, whose memo holds no saga, is answered.
   */
  async existing(id: string, fqn: string): Promise<TemporalSagaRun> {
    const handle = this._clientOf().workflow.getHandle(id);
    const described = await handle.describe();
    if (!this._isOwn(described.memo)) {
      throw new DeveloperError(
        'leyyo.flow.temporal.id-taken',
        `The id ${id} is a run of another tenant`,
        { id, saga: fqn },
      );
    }
    const taken = described.memo?.['saga'];
    if (taken !== undefined && taken !== fqn) {
      throw new DeveloperError(
        'leyyo.flow.temporal.id-taken',
        `The id ${id} is a run of ${typeof taken === 'string' ? taken : JSON.stringify(taken)}, not of ${fqn}`,
        { id, saga: fqn },
      );
    }
    return described.status.name === 'RUNNING'
      ? handle.query<TemporalSagaRun>(STATE)
      : this._closedRun(handle, described);
  }

  /** The run as it is now. */
  async state(id: string): Promise<TemporalSagaRun> {
    const { handle } = await this._own(id);
    return handle.query<TemporalSagaRun>(STATE);
  }

  /** Hands the run an event. */
  async signal(id: string, event: string, key: string, data: unknown): Promise<void> {
    const { handle } = await this._own(id);
    await handle.signal(EVENT, { event, key, data });
  }

  /** Tries the compensation of a failed run again; see `TemporalSagas`. */
  retryCompensation(id: string): Promise<TemporalSagaRun> {
    return this._failedRun(id, RETRY);
  }

  /** Closes a failed run as handled; see `TemporalSagas`. */
  close(id: string, note: string | undefined): Promise<TemporalSagaRun> {
    return this._failedRun(id, CLOSE, note === undefined ? {} : { note });
  }

  /** Registers the search attribute of the waits once in the client's namespace. */
  async prepare(): Promise<void> {
    const client = this._clientOf();
    const { namespace } = client.options;
    const { operatorService } = client.connection;
    const listed = await operatorService.listSearchAttributes({ namespace });
    if (listed.customAttributes[WAIT_ATTRIBUTE] === undefined) {
      try {
        await operatorService.addSearchAttributes({
          namespace,
          searchAttributes: {
            [WAIT_ATTRIBUTE]:
              temporal.api.enums.v1.IndexedValueType.INDEXED_VALUE_TYPE_KEYWORD_LIST,
          },
        });
      } catch (e) {
        if ((e as { code?: number }).code !== ALREADY_EXISTS) {
          throw e;
        }
      }
    }
    this._isSearchable = true;
  }

  /** Signals the running runs that wait for the event with the key; answers how many. */
  async signalWaiting(event: string, key: string, data: unknown): Promise<number> {
    if (!this._isSearchable) {
      throw new DeveloperError(
        'leyyo.flow.temporal.not-prepared',
        'A signal by event and key needs temporalSagas.prepare() at start',
        { event },
      );
    }
    const client = this._clientOf();
    const wait = `${event}|${key}`.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
    const query = `${WAIT_ATTRIBUTE} = '${wait}' AND ExecutionStatus = 'Running'`;
    let count = 0;
    for await (const found of client.workflow.list({ query })) {
      // The reply of a job names one run by the job's id; an event's key may repeat in each tenant.
      if (event !== REPLY_EVENT && !this._isOwn(found.memo)) {
        continue;
      }
      await client.workflow.getHandle(found.workflowId).signal(EVENT, { event, key, data });
      count++;
    }
    return count;
  }

  /**
   * A run this call may see.
   * @throws {RecordNotFoundError} for a missing one, and for one of another tenant alike.
   */
  private async _own(id: string): Promise<{
    readonly handle: WorkflowHandle;
    readonly described: WorkflowExecutionDescription;
  }> {
    const handle = this._clientOf().workflow.getHandle(id);
    let described: WorkflowExecutionDescription;
    try {
      described = await handle.describe();
    } catch (e) {
      throw e instanceof WorkflowNotFoundError ? sagaIsolation.notFound(id) : e;
    }
    if (!this._isOwn(described.memo)) {
      throw sagaIsolation.notFound(id);
    }
    return { handle, described };
  }

  /** Whether the call may see a run, by its memo; one started before 0.1.18 has no tenant in it. */
  private _isOwn(memo: Readonly<Record<string, unknown>> | undefined): boolean {
    const isolation = memo?.['isolation'] as Readonly<Record<string, string>> | undefined;
    return sagaIsolation.isOwn(isolation === undefined ? {} : { isolation });
  }

  /**
   * A run whose workflow is closed: its result when it ended by itself; else (terminated,
   * cancelled, timed out) its last state, `failed` with `WorkflowClosedError`.
   */
  private async _closedRun(
    handle: WorkflowHandle,
    described: WorkflowExecutionDescription,
  ): Promise<TemporalSagaRun> {
    if (described.status.name === 'COMPLETED') {
      return handle.result() as Promise<TemporalSagaRun>;
    }
    const status = described.status.name;
    let last: TemporalSagaRun | undefined;
    try {
      last = await handle.query<TemporalSagaRun>(STATE);
    } catch {
      // No worker can replay it now: the run as Temporal describes it.
      last = undefined;
    }
    const error = new WorkflowClosedError({ id: described.workflowId, status });
    return {
      id: described.workflowId,
      saga: last?.saga ?? (described.memo?.['saga'] as string | undefined) ?? '',
      results: last?.results ?? {},
      startedAt: last?.startedAt ?? described.startTime.toISOString(),
      ...(described.closeTime === undefined
        ? {}
        : { finishedAt: described.closeTime.toISOString() }),
      status: 'failed',
      error: { name: getFqn(WorkflowClosedError) ?? 'WorkflowClosedError', message: error.message },
    };
  }

  /** An update for a failed run; a run that is not failed (or ended for good) is refused. */
  private async _failedRun(id: string, update: string, arg?: object): Promise<TemporalSagaRun> {
    const { handle, described } = await this._own(id);
    if (described.status.name !== 'RUNNING') {
      const run = await this._closedRun(handle, described);
      // A workflow Temporal ended itself says how (terminated, ...); one that ended is closed.
      const status =
        described.status.name === 'COMPLETED'
          ? run.closedAt === undefined
            ? run.status
            : 'closed'
          : described.status.name.toLowerCase();
      throw new SagaRunNotFailedError({ id, saga: run.saga, status });
    }
    try {
      return await (arg === undefined
        ? handle.executeUpdate<TemporalSagaRun, []>(update)
        : handle.executeUpdate<TemporalSagaRun, [object]>(update, { args: [arg] }));
    } catch (e) {
      const cause = e instanceof WorkflowUpdateFailedError ? e.cause : undefined;
      if (cause instanceof ApplicationFailure && cause.type === NOT_FAILED) {
        const [details] = cause.details as [Record<string, unknown>?];
        throw new SagaRunNotFailedError({ ...details, id });
      }
      throw e;
    }
  }
}
