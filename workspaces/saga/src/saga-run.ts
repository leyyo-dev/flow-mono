import { Field } from '@leyyo/core';
import { Entity, Filterable, Sortable, type EntityDocument } from '@leyyo/entity';
import { FQN } from './leyyo/namespace.ts';
import './literals.ts';
import type { SagaStatus } from './saga-status.ts';

/** An error a run keeps: the step it came from, its class name and its message. */
export interface SagaRunError {
  /** The step whose command (or compensation) failed; missing for an error of the run itself. */
  readonly step?: string;
  /**
   * The FQN of the error's class (`velo.stock.OutOfStockError`), as the error answers carry it and
   * `findByFqn` of `@leyyo/core` revives it; the class name for a class without an FQN, and the
   * `typeof` of a thrown value that is not an error (`string`).
   */
  readonly name: string;
  /** Its message. */
  readonly message: string;
}

/**
 * A run of a saga as it is stored: one record of the entity `leyyo.flow.saga.SagaRun` per run, written
 * after every step with its revision.
 */
export interface SagaRunRecord<D = unknown> extends EntityDocument {
  /** The id of the run: given to `start`, else a UUID. */
  readonly id: string;
  /** The FQN of the saga. */
  readonly saga: string;
  readonly status: SagaStatus;
  /**
   * While `running`, the index of the next step to run; while `compensating`, the index of the
   * next step to undo (counting down); after the end, where it stopped.
   */
  readonly step: number;
  /** The names of the steps when the run started; a run whose saga changed them fails. */
  readonly steps: readonly string[];
  /** What the run was started with (JSON). */
  readonly data: D;
  /**
   * The isolation values (the tenant) of the call that started the run; every step runs in them.
   * Missing without an isolation. Never the caller's identity: a run going on later never acts
   * as that user.
   */
  readonly isolation?: Readonly<Record<string, string>>;
  /** What the command of each completed step returned (JSON), by step name. */
  readonly results: Readonly<Record<string, unknown>>;
  /** The error that started the compensation. */
  readonly error?: SagaRunError;
  /** The error of the compensation that kept failing, for a `failed` run. */
  readonly compensationError?: SagaRunError;
  /** The tries of the current step (or compensation) so far. */
  readonly attempts: number;
  /**
   * How often the recovery took the run over from a driver that died, since its last step was
   * written; past `SagaSettings.maxTakeOvers` the run is given up. Missing before the first one.
   */
  readonly takeOvers?: number;
  /** The driver that holds the run (a process); removed when the run ends. */
  readonly owner?: string;
  /**
   * Until when the owner holds the run (ISO 8601); after it, the recovery of any pod takes it over.
   * @see ISO 8601
   */
  readonly leaseUntil?: string;
  /** When a person closed the `failed` run as handled (ISO 8601). */
  readonly closedAt?: string;
  /** What the person wrote when closing it. */
  readonly closeNote?: string;
  /** The event a `waiting` run waits for, `[event, key]` as JSON; the signal finds it by this. */
  readonly waitKey?: string;
  /** Until when a `waiting` run waits (ISO 8601); after it, its wait timed out. */
  readonly waitUntil?: string;
  /** When the whole run times out (ISO 8601), for a saga with `timeoutMs`. */
  readonly deadline?: string;
  /**
   * When the run ended (ISO 8601).
   * @see ISO 8601
   */
  readonly finishedAt?: string;
  /** When the run started (ISO 8601), a system field of the repository. */
  readonly createdAt: string;
  /** When it was last written (ISO 8601), a system field of the repository. */
  readonly updatedAt: string;
  /** The revision of the record; every write checks it. */
  readonly _revision: number;
}

/**
 * The entity of the runs of every saga (`leyyo.flow.saga.SagaRun`). Where its records live is the
 * application's record store (`SagaRunEntity`); `leyyo run entity.schema` creates its collection.
 */
@Entity(FQN, { softDelete: false })
export class SagaRun {
  /** The id of the run. */
  @Field('string')
  id!: string;
  /** The FQN of the saga. */
  @Field('string')
  @Filterable()
  saga!: string;
  /** Where the run is. */
  @Field('leyyo.flow.saga.SagaStatus')
  @Filterable()
  status!: SagaStatus;
  /** The index of the next step to run or to undo. */
  @Field('leyyo.core.Integer')
  step!: number;
  /** The names of the steps when the run started. */
  @Field('unknown')
  steps!: string[];
  /** What the run was started with. */
  @Field('unknown')
  data!: unknown;
  /** The isolation values of the call that started the run. */
  @Field('unknown')
  isolation?: Record<string, string>;
  /** What each completed step returned, by step name. */
  @Field('unknown')
  results!: Record<string, unknown>;
  /** The error that started the compensation. */
  @Field('unknown')
  error?: SagaRunError;
  /** The error of the compensation that kept failing. */
  @Field('unknown')
  compensationError?: SagaRunError;
  /** The tries of the current step so far. */
  @Field('leyyo.core.Integer')
  attempts!: number;
  /** The take-overs since the last step was written. */
  @Field('leyyo.core.Integer | undefined')
  takeOvers?: number;
  /** The driver that holds the run. */
  @Field('string | undefined')
  owner?: string;
  /** Until when the owner holds the run. */
  @Field('string | undefined')
  @Filterable()
  @Sortable()
  leaseUntil?: string;
  /** When a person closed the failed run as handled. */
  @Field('string | undefined')
  @Filterable()
  closedAt?: string;
  /** What the person wrote when closing it. */
  @Field('string | undefined')
  closeNote?: string;
  /** The event a waiting run waits for. */
  @Field('string | undefined')
  @Filterable()
  waitKey?: string;
  /** Until when a waiting run waits. */
  @Field('string | undefined')
  @Filterable()
  waitUntil?: string;
  /** When the whole run times out. */
  @Field('string | undefined')
  @Filterable()
  deadline?: string;
  /** When the run ended. */
  @Field('string | undefined')
  finishedAt?: string;
}
