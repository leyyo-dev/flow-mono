import type { AnyClass } from '@leyyo/core';

/** Every field of `T`, nested ones too, as read-only; functions stay as they are. */
export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

/** What a guard, an action and a hook get: the move, the document and the payload of the call. */
export interface TransitionContext<S extends string, D> {
  /** The name of the machine. */
  readonly machine: string;
  /** The state the document is in. */
  readonly from: S;
  /** The state the document moves to. */
  readonly to: S;
  /**
   * The document. A guard and a `before` hook get the document of the call, an action and an
   * `after` hook its draft copy.
   */
  readonly doc: D;
  /** The payload of the call; the function narrows it. */
  readonly payload: unknown;
}

/** Decides whether a move may happen; it never changes the document. */
export type TransitionGuard<S extends string, D> = (
  ctx: TransitionContext<S, DeepReadonly<D>>,
) => boolean | Promise<boolean>;

/** Changes the draft copy of the document during a move. */
export type TransitionAction<S extends string, D> = (
  ctx: TransitionContext<S, D>,
) => void | Promise<void>;

/**
 * Runs before or after the action of a move, reading the document. A hook that throws stops the
 * move; nothing is returned, so the caller saves nothing.
 */
export type TransitionHook<S extends string, D> = (
  ctx: TransitionContext<S, DeepReadonly<D>>,
) => void | Promise<void>;

/** The functions a move names, by their names in the machine's pools. */
export interface TransitionRule<
  G extends string = string,
  A extends string = string,
  H extends string = string,
> {
  /** A guard of `guards`; the move is refused when it answers `false`. */
  readonly guard?: G;
  /** A hook of `hooks`, after the default `before` hook. */
  readonly before?: H;
  /** An action of `actions`, run on the draft copy. */
  readonly action?: A;
  /** A hook of `hooks`, before the default `after` hook. */
  readonly after?: H;
}

/**
 * The moves of a machine: for each state, the states it may go to, with `true` for a plain move or
 * a rule. A state without an entry is final. A state never moves to itself.
 */
export type TransitionMatrix<
  S extends string,
  G extends string,
  A extends string,
  H extends string,
> = {
  readonly [F in S]?: Readonly<Partial<Record<Exclude<S, F>, true | TransitionRule<G, A, H>>>>;
};

/**
 * The moves an event name makes, by the state the document is in: `approve: { draft: 'active',
 * review: 'published' }`. Each one must be a move of the matrix, which keeps its guard and functions.
 */
export type EventMoves<S extends string> = {
  readonly [F in S]?: Exclude<S, F>;
};

/**
 * What happens when a document stays in a state too long. `after` is an ISO 8601 duration of
 * weeks, days, hours, minutes and seconds (`P3D`, `PT4H30M`), or a function of the document that
 * gives one (or milliseconds). At least one of `to`, `action` and `trigger`:
 * `to` makes that move of the matrix (its guard and functions run); `action` changes the document
 * without a move; `trigger` names an event topic sent after the change is saved.
 */
export interface StateTimeout<S extends string, D, A extends string> {
  readonly after: string | ((doc: DeepReadonly<D>) => string | number);
  readonly to?: S;
  readonly action?: A;
  readonly trigger?: string;
}

/** The timeouts of the states that have one. */
export type MachineTimeouts<S extends string, D, A extends string> = {
  readonly [F in S]?: StateTimeout<Exclude<S, F>, D, A>;
};

/** A timeout of a state, made concrete for one document. */
export interface DueTimeout<S extends string> {
  /** After how long it fires, from when the document entered the state. */
  readonly delayMs: number;
  readonly to?: S;
  readonly action?: string;
  readonly trigger?: string;
}

/** What a fired timeout did: the caller saves `to` and `doc`, then sends `trigger`. */
export interface TimeoutResult<S extends string, D> extends TransitionResult<S, D> {
  /** The topic of the event to send after the save, when the timeout has one. */
  readonly trigger?: string;
}

/** The hooks that run on every move of a machine. */
export interface MachineDefaults<H extends string = string> {
  /** Runs first, before the `before` hook of the move. */
  readonly before?: H;
  /** Runs last, after the `after` hook of the move. */
  readonly after?: H;
}

/** The functions of a machine, by name. */
export interface MachineFunctions<
  S extends string,
  D,
  G extends string,
  A extends string,
  H extends string,
> {
  /** The guards that the moves name. */
  readonly guards?: Readonly<Record<G, TransitionGuard<S, D>>>;
  /** The actions that the moves name. */
  readonly actions?: Readonly<Record<A, TransitionAction<S, D>>>;
  /** The hooks that the moves and the defaults name. */
  readonly hooks?: Readonly<Record<H, TransitionHook<S, D>>>;
}

/** What `stateMachines.define` makes a machine of. */
export interface MachineSpec<
  S extends string,
  D,
  G extends string,
  A extends string,
  H extends string,
  V extends string = never,
> extends MachineFunctions<S, D, G, A, H> {
  /** The name of the machine, in errors and logs; an FQN (`velo.catalog.BikeStatus`). */
  readonly name: string;
  /** Every state, e.g. the `{Domain}Items` of a literal. */
  readonly states: readonly [S, ...S[]];
  /** The state of a new document. */
  readonly initial: NoInfer<S>;
  /** The hooks that run on every move. */
  readonly defaults?: MachineDefaults<NoInfer<H>>;
  /** The moves. */
  readonly transitions: TransitionMatrix<NoInfer<S>, NoInfer<G>, NoInfer<A>, NoInfer<H>>;
  /** Optional names for moves, for `send`; a move without one is reached by its target state. */
  readonly events?: Readonly<Record<V, EventMoves<NoInfer<S>>>>;
  /** What happens to a document that stays in a state too long. */
  readonly timeouts?: MachineTimeouts<NoInfer<S>, D, NoInfer<A>>;
  /**
   * Copies the document into the draft that the action changes; `structuredClone` by default,
   * which keeps plain data only (no class instances, no functions).
   */
  readonly clone?: (doc: D) => D;
}

/** What `StateMachine.extend` adds to or changes in a machine. */
export interface MachineExtension<
  S extends string,
  E extends string,
  D,
  G extends string,
  A extends string,
  H extends string,
  G2 extends string,
  A2 extends string,
  H2 extends string,
  V2 extends string = never,
> extends MachineFunctions<S | E, D, G2, A2, H2> {
  /** The name of the new machine. */
  readonly name: string;
  /** The states added to those of the machine. */
  readonly states?: readonly [E, ...E[]];
  /** The state of a new document, when it changes. */
  readonly initial?: NoInfer<S | E>;
  /** The default hooks, when they change. */
  readonly defaults?: MachineDefaults<NoInfer<H | H2>>;
  /**
   * The moves added or changed; `false` removes a move of the machine. The rules of a state are
   * merged with the machine's, target by target.
   */
  readonly transitions?: {
    readonly [F in NoInfer<S | E>]?: Readonly<
      Partial<
        Record<
          Exclude<NoInfer<S | E>, F>,
          boolean | TransitionRule<NoInfer<G | G2>, NoInfer<A | A2>, NoInfer<H | H2>>
        >
      >
    >;
  };
  /**
   * Events added or changed, merged with the machine's by the state they start from; `false`
   * removes the move of an event from that state.
   */
  readonly events?: Readonly<
    Record<V2, { readonly [F in NoInfer<S | E>]?: Exclude<NoInfer<S | E>, F> | false }>
  >;
  /** Timeouts added or changed by state; `false` removes the timeout of a state. */
  readonly timeouts?: {
    readonly [F in NoInfer<S | E>]?:
      StateTimeout<Exclude<NoInfer<S | E>, F>, D, NoInfer<A | A2>> | false;
  };
  /** The copy of the document, when it changes. */
  readonly clone?: (doc: D) => D;
}

/** One move asked of a machine. */
export interface TransitionInput<S extends string, D> {
  /** The state the document is in, as it was read. */
  readonly from: S;
  /** The state to move to. */
  readonly to: S;
  /**
   * The document. The machine never changes it: the action works on a copy. Guards and `before`
   * hooks read this object itself, typed read-only but not frozen, so they must not change it.
   */
  readonly doc: D;
  /** Anything the guards, actions and hooks need from the caller. */
  readonly payload?: unknown;
}

/** One move asked of a machine by its event name. */
export interface EventInput<S extends string, V extends string, D> {
  /** The name of the move. */
  readonly event: V;
  /** The state the document is in, as it was read. */
  readonly from: S;
  /** The document, as in `TransitionInput`. */
  readonly doc: D;
  /** Anything the guards, actions and hooks need from the caller. */
  readonly payload?: unknown;
}

/** A move that happened: the caller saves `to` and `doc`. */
export interface TransitionResult<S extends string, D> {
  /** The state the document was in. */
  readonly from: S;
  /** The new state. */
  readonly to: S;
  /** The changed copy of the document; the input document is as it was. */
  readonly doc: D;
}

/** A machine without its functions, as plain JSON: to keep in a database or a file. */
export interface StateMachineJson {
  /** The name of the machine. */
  readonly name: string;
  /** Every state. */
  readonly states: readonly string[];
  /** The state of a new document. */
  readonly initial: string;
  /** The default hooks, by name. */
  readonly defaults?: MachineDefaults;
  /** The moves, with the functions by name. */
  readonly transitions: Readonly<Record<string, Readonly<Record<string, true | TransitionRule>>>>;
  /** The event names of moves, by the state they start from. */
  readonly events?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** The timeouts by state, `after` always a duration here. */
  readonly timeouts?: Readonly<
    Record<string, { after: string; to?: string; action?: string; trigger?: string }>
  >;
}

/**
 * A state machine: the states of a document and the moves between them. It keeps no document and
 * no state; the caller reads the document, asks for a move and saves the result, so several
 * processes can share one machine and the store decides who wins (a revision or a CAS).
 */
export interface StateMachine<
  S extends string,
  D,
  G extends string = string,
  A extends string = string,
  H extends string = string,
  V extends string = string,
> {
  /** The name of the machine. */
  readonly name: string;
  /** Every state. */
  readonly states: readonly [S, ...S[]];
  /** The state of a new document. */
  readonly initial: S;
  /** The states the machine may move to from `from`, guards not asked; `[]` for a final state. */
  listTargets(from: S): S[];
  /** The states that `doc` may move to from `from`, guards asked with `payload`. */
  listAllowed(from: S, doc: D, payload?: unknown): Promise<S[]>;
  /** Whether the move exists and its guard allows it. */
  isAllowed(input: TransitionInput<S, D>): Promise<boolean>;
  /**
   * Makes the move: the guard, the default and the move's `before` hooks, the action on a draft
   * copy, the move's and the default `after` hooks. When any of them throws, the error goes to the
   * caller and nothing changed.
   * @throws {TransitionNotAllowedError} when the machine has no such move.
   * @throws {TransitionRefusedError} when the guard of the move said no.
   */
  transition(input: TransitionInput<S, D>): Promise<TransitionResult<S, D>>;
  /** The event names that have a move from `from`, guards not asked. */
  listEvents(from: S): V[];
  /**
   * Makes the move of an event from the document's state, like `transition` to its target.
   * @throws {EventNotAllowedError} when the event has no move from `from`.
   * @throws {TransitionRefusedError} when the guard of the move said no.
   */
  send(input: EventInput<S, V, D>): Promise<TransitionResult<S, D>>;
  /** The timeout of `state` for this document, or `undefined` when the state has none. */
  findTimeout(state: S, doc: D): DueTimeout<S> | undefined;
  /**
   * Fires the timeout of `state`: its move (like `transition`), or its action on a copy without a
   * move; the result names the trigger to send after the save.
   * @throws {DeveloperError} `leyyo.flow.fsm.no-timeout` when the state has none.
   * @throws {TransitionRefusedError} when the guard of its move said no.
   */
  fireTimeout(input: {
    readonly state: S;
    readonly doc: D;
    readonly payload?: unknown;
  }): Promise<TimeoutResult<S, D>>;
  /**
   * A new machine with more states, more functions and changed moves; this machine stays as it
   * is. Called as `machine.extend<NewDoc>()({ ... })`, so the new names are inferred.
   */
  extend<D2 extends D = D>(): <
    E extends string = never,
    G2 extends string = never,
    A2 extends string = never,
    H2 extends string = never,
    V2 extends string = never,
  >(
    spec: MachineExtension<S, E, D2, G, A, H, G2, A2, H2, V2>,
  ) => StateMachine<S | E, D2, G | G2, A | A2, H | H2, V | V2>;
  /**
   * The machine without its functions, for `stateMachines.fromJson`.
   * @throws {DeveloperError} `leyyo.flow.fsm.not-serializable` when a timeout's `after` is a
   * function.
   */
  toJSON(): StateMachineJson;
}

/** What a field's rule `IsState` needs of a machine: its name, its states and its JSON. */
export type MachineOfField = Pick<StateMachine<string, never>, 'name' | 'states' | 'toJSON'>;

/**
 * The machine of `IsState`: the machine, or a function that gives it, for a machine defined after
 * the class it is used on (a machine typed with the class itself).
 */
export type IsStateOptions = MachineOfField | (() => MachineOfField);

/** Makes state machines. */
export interface StateMachines {
  /**
   * Makes a machine, checking that every state, guard, action and hook it names exists. Called as
   * `stateMachines.define<State, Doc>()({ ... })`: the states and the document are given, the names
   * of the functions are inferred, so a move can name only a function that exists.
   * @throws {DeveloperError} `leyyo.flow.fsm.invalid-machine` for a spec that names something
   * missing, repeats a state, moves a state to itself or gives an event a move the matrix lacks.
   */
  define<S extends string, D>(): <
    G extends string = never,
    A extends string = never,
    H extends string = never,
    V extends string = never,
  >(
    spec: MachineSpec<S, D, G, A, H, V>,
  ) => StateMachine<S, D, G, A, H, V>;
  /**
   * Makes a machine of its JSON (`StateMachine.toJSON`) and the functions it names, e.g. a machine
   * kept in a database. The JSON is checked like a spec.
   * @throws {DeveloperError} `leyyo.flow.fsm.invalid-machine` for JSON that is not a machine or
   * names a function that `functions` lacks.
   */
  fromJson<S extends string, D>(
    json: StateMachineJson,
    functions?: MachineJsonFunctions<S, D>,
  ): StateMachine<S, D>;
  /**
   * The machine whose state a field of a DTO holds, named by its rule `@IsState(...)`; `undefined`
   * when the field has none (or the class has no such field).
   */
  findByField(cls: AnyClass, field: string): MachineOfField | undefined;
}

/** The functions that `stateMachines.fromJson` joins with the JSON of a machine. */
export interface MachineJsonFunctions<S extends string, D> extends MachineFunctions<
  S,
  D,
  string,
  string,
  string
> {
  /** Copies the document into the draft; `structuredClone` by default. */
  readonly clone?: (doc: D) => D;
}
