import type { CommandDto } from '@leyyo/cqrs';
import type { RetryOptions } from '@leyyo/util-retry';
import type { SagaRunRecord } from './saga-run.ts';

/** What the completed steps of a run returned (JSON), by step name. */
export type SagaResults = Readonly<Record<string, unknown>>;

/** What a step (or its compensation) knows of its run. */
export interface SagaStepContext {
  /** The id of the run. */
  readonly runId: string;
  /** The FQN of the saga. */
  readonly saga: string;
  /** The name of the step. */
  readonly step: string;
  /**
   * The idempotency key of the call: `{runId}.{step}` for the step, `{runId}.{step}.compensate`
   * for its compensation. A step may run more than once (a retry, a pod that died after the
   * command and before the run was written), so its command does its work once per key.
   */
  readonly key: string;
  /** The try of this call, 1 for the first one; it goes on counting after a takeover. */
  readonly attempt: number;
  /** What the steps before returned, by step name. */
  readonly results: SagaResults;
}

/**
 * One step of a saga: the command it sends and, optionally, the command that undoes it.
 * ```ts
 * {
 *   name: 'reserve-stock',
 *   run: (data, ctx) => Object.assign(new ReserveStock(), { orderId: data.orderId, key: ctx.key }),
 *   compensate: (data, results) => Object.assign(new ReleaseStock(), { reservationId: results['reserve-stock'] }),
 * }
 * ```
 */
export interface SagaStep<D> {
  /** The name of the step, kebab-case, unique in the saga; its result is kept under it. */
  readonly name: string;
  /**
   * The command of the step, sent with `cqrsCommands.send` of `@leyyo/cqrs` (so it may be routed to
   * another service); what its handler returns is kept under the step's name. The command must
   * answer with its result: a local handler or a transport that answers (HTTP), never one that
   * answers only a receipt (a queue answers the id of a job).
   */
  readonly run?: (data: D, ctx: SagaStepContext) => CommandDto<unknown>;
  /**
   * Instead of `run`: the step waits for an event (an order paid by a bank transfer, a parcel
   * delivered). The run is `waiting` until `sagas.signal(event, key, data)`, whose data is the
   * step's result; after `timeoutMs` the wait fails with `SagaWaitTimeoutError` and the completed
   * steps are undone. A step has `run` or `waitFor`, never both.
   */
  readonly waitFor?: SagaWait<D>;
  /**
   * With `run`: its command goes through a queue with a reply queue (`reply` of `cqrsQueue` of
   * `@leyyo/cqrs-queue`), so `send` answers a job id; the run waits for the reply of that job
   * (`sagas.reply`), whose result is the step's result. A refused command (an `error` in the
   * reply) did nothing: the steps before are undone. Past `timeoutMs` the wait fails with
   * `SagaWaitTimeoutError` and the step is undone too, as its command may have run.
   */
  readonly awaitReply?: SagaReplyWait;
  /**
   * The command that undoes the step, sent in reverse order when a later step fails; a step without
   * one is skipped then. It must also do nothing harm when there is nothing to undo: a step that
   * failed at runtime (its effect is unknown) is compensated too.
   */
  readonly compensate?: (
    data: D,
    results: SagaResults,
    ctx: SagaStepContext,
  ) => CommandDto<unknown>;
  /**
   * How the step and its compensation are tried again after a runtime failure; the settings'
   * `retryTimes`, `retryDelayMs` and `retryMaxDelayMs` when missing.
   */
  readonly retry?: RetryOptions;
  /**
   * How long one try may take, in milliseconds; a slower try is a runtime failure
   * (`SagaStepTimeoutError`). Keep it below `SagaSettings.leaseMs`. No limit when missing.
   */
  readonly timeoutMs?: number;
  /**
   * Whether an error of the step is a runtime failure, tried again, rather than a refusal, which
   * starts the compensation at once; `sagas.isRetryable` when missing.
   */
  readonly isRetryable?: (error: unknown) => boolean;
}

/** How a step waits for the reply of its queued command. */
export interface SagaReplyWait {
  /** How long it waits at most, in milliseconds; for ever when missing. */
  readonly timeoutMs?: number;
}

/**
 * The reply of a command sent through a queue (`CqrsQueueReply` of `@leyyo/cqrs-queue`), as
 * `sagas.reply` takes it.
 */
export interface SagaReply {
  /** The id of the job the command was sent as. */
  readonly jobId: string;
  /** What the handler returned. */
  readonly result?: unknown;
  /** The refusal of the handler: the FQN of its class and its message. */
  readonly error?: { readonly name: string; readonly message: string };
}

/** What a waiting step waits for. */
export interface SagaWait<D> {
  /** The name of the event, dotted lowercase kebab-case (`velo.payments.transfer-received`). */
  readonly event: string;
  /** The correlation key of the run's event (the order's id), from its data and results. */
  readonly key: (data: D, results: SagaResults) => string;
  /** How long it waits at most, in milliseconds; for ever when missing. */
  readonly timeoutMs?: number;
}

/** What `sagas.define` takes. */
export interface SagaSpec<D> {
  /**
   * The FQN of the saga, the application's own (`velo.sales.PlaceOrder`); the topics of its
   * end events are made of it (`velo.sales.place-order.completed`).
   */
  readonly fqn: string;
  /** The steps, in the order they run; one at least. */
  readonly steps: readonly SagaStep<D>[];
  /**
   * How long a whole run may take, in milliseconds; past it the run fails with `SagaTimeoutError`
   * and its completed steps are undone, also while a step keeps being tried again. No limit when
   * missing.
   */
  readonly timeoutMs?: number;
}

/** What `start` takes beside the data. */
export interface SagaStartOptions {
  /**
   * The id of the run, so a start sent twice starts one run (the order's id, a request id); a
   * UUID when missing. A run with the id answers as it is.
   */
  readonly id?: string;
}

/** The topics of the end events of a saga, one per end. */
export interface SagaTopics {
  /** Every step done: `{saga}.completed`. */
  readonly completed: string;
  /** A step refused or kept failing and every completed step was undone: `{saga}.compensated`. */
  readonly compensated: string;
  /** A compensation kept failing; a person has to look at the run: `{saga}.failed`. */
  readonly failed: string;
}

/**
 * A saga: a business process over several services, one command per step, with the commands that
 * undo the completed steps in reverse order when a later one fails. `sagas.define` makes it.
 */
export interface Saga<D> {
  /** The FQN of the saga. */
  readonly fqn: string;
  /** The names of its steps, in order. */
  readonly steps: readonly string[];
  /** The topics of its end events. */
  readonly topics: SagaTopics;
  /** Its definition as `sagas.define` checked it; another driver (Temporal) runs its steps. */
  readonly spec: SagaSpec<D>;
  /**
   * Starts a run and drives it to its end in the caller's flow: answers the run as it ended
   * (`completed`, `compensated` or `failed`), or as it is when another driver took it over. A
   * failure of the store of the runs is thrown; the run then goes on in the recovery of
   * `FlowHost` once its lease ran out. A run that reached a waiting step answers `waiting`.
   * @throws {DeveloperError} `leyyo.flow.saga.id-taken` for an id of a run of another saga.
   */
  start(data: D, options?: SagaStartOptions): Promise<SagaRunRecord<D>>;
  /** The run of this saga with the id, or `undefined`. */
  find(id: string): Promise<SagaRunRecord<D> | undefined>;
}
