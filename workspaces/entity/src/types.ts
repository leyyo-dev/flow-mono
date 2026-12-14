import type { AnyClass } from '@leyyo/core';
import type { InsertOptions, StoredRecord } from '@leyyo/entity';
import type { StateMachine } from '@leyyo/flow-fsm';

/** What `entityMachines.bind` takes besides the machine. */
export interface BindOptions<D> {
  /** The entity class; its repository must exist when the machine is used. */
  readonly entity: AnyClass;
  /** The field that holds the state. */
  readonly field: keyof D & string;
  /**
   * The topic of the event of every move, written to the outbox with the record; from the
   * machine's name when missing (`velo.rental.BikeState` gives `velo.rental.bike-state.moved`).
   */
  readonly topic?: string;
}

/** A move asked by its target state. */
export interface MoveInput<S extends string> {
  /** The state to move to. */
  readonly to: S;
  /** Anything the guards, actions and hooks need. */
  readonly payload?: unknown;
  /** The revision the caller read; another one fails with `RevisionConflictError`. */
  readonly revision?: number;
}

/** A move asked by its event name. */
export interface SendInput<V extends string> {
  /** The name of the move. */
  readonly event: V;
  /** Anything the guards, actions and hooks need. */
  readonly payload?: unknown;
  /** The revision the caller read; another one fails with `RevisionConflictError`. */
  readonly revision?: number;
}

/** The event of a move, written to the outbox in the transaction of the record. */
export interface MovedEventData {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  /** The event name, when the move was sent by one. */
  readonly event?: string;
  /** `timeout` when the timeout of `from` made the move. */
  readonly cause?: 'timeout';
}

/**
 * A state machine on the state field of an entity: it reads the record, makes the move and saves
 * the result with the record's revision and the move's event in one write, and schedules the
 * timeout of the new state as a delayed job tied to the record.
 */
export interface EntityMachine<S extends string, D extends object, V extends string = string> {
  /** The machine. */
  readonly machine: StateMachine<S, D, string, string, string, V>;
  /** The entity class. */
  readonly entity: AnyClass;
  /** The field that holds the state. */
  readonly field: keyof D & string;
  /** The topic of the moves' events. */
  readonly topic: string;
  /**
   * Inserts a record in the machine's initial state (or the state it gives) and schedules that
   * state's timeout.
   * @throws {TransitionNotAllowedError} when the record names a state the machine does not have.
   */
  create(input: Partial<D>, options?: InsertOptions): Promise<StoredRecord<D>>;
  /**
   * Moves the record to `to`: the move of the machine, saved with the record's revision and the
   * moved event; the timeout of the new state is scheduled.
   * @throws {RecordNotFoundError}, {RevisionConflictError} of `@leyyo/entity`;
   * {TransitionNotAllowedError}, {TransitionRefusedError} of `@leyyo/flow-fsm`.
   */
  move(id: string, input: MoveInput<S>): Promise<StoredRecord<D>>;
  /**
   * Moves the record by an event name, like `move`.
   * @throws {EventNotAllowedError} of `@leyyo/flow-fsm` when the event has no move from its state.
   */
  send(id: string, input: SendInput<V>): Promise<StoredRecord<D>>;
  /**
   * Refuses a change of the state field that does not come from this machine; called from the
   * repository's `beforeUpdate(next, current)`.
   * @throws {StateChangeDeniedError}
   */
  checkUpdate(next: D, current: D): void;
}

/** Binds state machines to entities. */
export interface EntityMachines {
  /**
   * Binds a machine to the state field of an entity; its timeouts run as delayed jobs of
   * `@leyyo/delayed-entity`.
   * @throws {DeveloperError} `leyyo.flow.entity.duplicate` for a second machine of the same name,
   * `leyyo.flow.entity.invalid-topic` when no topic comes from the machine's name,
   * `leyyo.flow.entity.other-machine` when the field's `@IsState` names another machine.
   */
  bind<
    S extends string,
    D extends object,
    G extends string,
    A extends string,
    H extends string,
    V extends string,
  >(
    machine: StateMachine<S, D, G, A, H, V>,
    options: BindOptions<D>,
  ): EntityMachine<S, D, V>;
  /** Forgets every binding; only for tests. */
  $testReset(): void;
}
