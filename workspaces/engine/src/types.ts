import type { DtoClass } from '@leyyo/core';
import type {
  ConnectorDefaultsJson,
  ConnectorDescriptorJson,
  ConnectorLookJson,
  JsonSchemaObject,
  LocalText,
  NodeJson,
  PortJson,
} from '@leyyo/flow-types';
import type { ConnectorKind } from './connector-kind.ts';
import type { PortKind } from './port-kind.ts';

/** A port of a connector besides `default` and `error`. */
export interface PortSpec {
  /** Kebab-case; never `default` or `error`. */
  readonly name: string;
  /** `neutral` when missing. */
  readonly kind?: PortKind;
  readonly label?: LocalText;
  readonly color?: string;
}

/** An edge that enters a node. */
export interface EnteringEdge {
  /** Its place in the blueprint's `edges`, which a version never changes. */
  readonly edge: number;
  /** The node it leaves. */
  readonly from: string;
  /** Whether a queued or a waiting node may still lead to it. */
  readonly isComing: boolean;
  /** Whether it comes back from what the node itself led to (the body of a loop). */
  readonly isBack: boolean;
}

/** The node a step runs for: its own ports and its share of the run. */
export interface NodeContext {
  readonly id: string;
  /** The names of the node's own ports (`NodeJson.ports`). */
  readonly ports: readonly string[];
  /** What the node kept in the run on its earlier visits (`ConnectorResult.state`). */
  readonly state: unknown;
  /** The node whose edge led here this time; missing at the start. */
  readonly from?: string;
  /** The edge that led here this time (`EnteringEdge.edge`); missing at the start. */
  readonly edge?: number;
  /** The rounds of the branch that led here (`QueueEntry.rounds`). */
  readonly rounds?: Readonly<Record<string, number>>;
  /** How many edges enter the node. */
  readonly incoming: number;
  /** The edges that enter the node; missing outside a run. */
  readonly entering?: readonly EnteringEdge[];
  /** The run the step belongs to. */
  readonly run?: { readonly id: string; readonly flow: string };
  /** The node's own ports with their kinds and labels (the buttons of a task). */
  readonly ownPorts?: readonly PortJson[];
}

/** What a step of a connector gets. */
export interface ConnectorContext<I> {
  /** The input, cast and checked by its DTO's rules when the connector gives a DTO. */
  readonly input: I;
  /** The `$config` values of the connector's `secrets`, by key. */
  readonly secrets: Readonly<Record<string, string>>;
  /**
   * The same on every try of the step: the idempotency key of its work. A connector that calls a
   * remote side passes it on (an `Idempotency-Key` header), so a try after a timeout does not do
   * the work twice.
   */
  readonly stepKey: string;
  /** The node; missing when the step runs outside a run. */
  readonly node?: NodeContext;
  /**
   * Aborted with `StepTimeoutError` when the try runs past the step's time limit: a connector
   * passes it to its remote calls (`fetch(url, { signal })`), so they stop instead of running on
   * while the next try starts. Never aborted without a time limit.
   */
  readonly signal: AbortSignal;
}

/** What a step of a connector answers: the port it leaves by (`default`) and its output. */
export interface ConnectorResult<O> {
  readonly port?: string;
  readonly output?: O;
  /** What the node keeps in the run for its next visits (a merge's arrivals); JSON. */
  readonly state?: unknown;
  /** The run goes on by no edge of this node this time (a merge still waiting). */
  readonly isHeld?: boolean;
  /** The node waits for a time, a signal or both; the run goes on by `onTime` or `onSignal`. */
  readonly wait?: StepWait;
  /**
   * Stops the branches still on their way here: the queued and waiting nodes from which this
   * node can be reached (a `Merge` `any` that went on with the first arrival).
   */
  readonly cancelUpstream?: boolean;
  /** The rounds the branches after this node carry; its own branch's when missing (a `Merge`). */
  readonly rounds?: Readonly<Record<string, number>>;
  /** Starts another flow as a run of its own once this step is written (the built-in `FlowCall`). */
  readonly call?: StepCall;
}

/** A flow a step starts: its version, its input, and whether the caller waits for its end. */
export interface StepCall {
  /** The callee, `fqn@version`; the version is pinned. */
  readonly flow: string;
  readonly input: unknown;
  /** `wait`: the step waits for the callee's end; `start`: the caller goes on at once. */
  readonly mode: 'wait' | 'start';
  /** The id of the callee's run: the step key, so a step tried again never starts a second one. */
  readonly id: string;
}

/** What a waiting node waits for, and the ports it leaves by. */
export interface StepWait {
  /** How long it waits; with a signal, the time after which it gives up. */
  readonly delayMs?: number;
  /** The signal that ends the wait: a name and a correlation key (an order id). */
  readonly signal?: { readonly name: string; readonly key: string };
  /** The port when the time passed; `default` when missing. */
  readonly onTime?: string;
  /** The port when the signal came; `default` when missing. */
  readonly onSignal?: string;
}

/** What a trigger gets to start runs. */
export interface ListenContext<O> {
  /** The `$config` values of the connector's `secrets`, by key. */
  readonly secrets: Readonly<Record<string, string>>;
  /**
   * Starts a run with the output of the trigger. With a `key` (the id of the event) the flow runs
   * once for it, however often and on however many pods it is emitted.
   */
  readonly emit: (output: O, options?: { readonly key?: string }) => Promise<void>;
}

/**
 * A connector the application attaches: what it is, how it looks, and its work. The engine knows
 * no channel; email, SMS or HTTP are connectors like any other.
 */
export interface ConnectorSpec<I = unknown, O = unknown> {
  /** Its FQN (`velo.notify.SendEmail`), from the application's namespace. */
  readonly fqn: string;
  /** A whole number from 1; a new version never changes the flows built on an older one. */
  readonly version: number;
  readonly kind: ConnectorKind;
  /** A DTO class (its JSON Schema is derived, its rules check the input) or a JSON Schema. */
  readonly input?: DtoClass<I> | JsonSchemaObject;
  /** A DTO class or a JSON Schema of the output. */
  readonly output?: DtoClass<O> | JsonSchemaObject;
  /** Ports besides `default` (and `error`, which every connector but a trigger has). */
  readonly ports?: readonly PortSpec[];
  /** Whether a node of it gives ports of its own (`NodeJson.ports`). */
  readonly dynamicPorts?: boolean;
  /**
   * Whether every own port of its nodes must lead somewhere when a flow is published
   * (`flowEngine.checkPublishing`): the buttons of a task, each a decision someone takes.
   */
  readonly isEveryPortConnected?: boolean;
  /** The `$config` keys it needs. */
  readonly secrets?: readonly string[];
  /**
   * Inputs taken as written, never filled with references: code and expressions, where a value
   * of the run must come in as data, never as text of the program. `flowEngine.check` refuses
   * `{{` in them.
   */
  readonly literalInputs?: readonly string[];
  /** Whether it changes something outside the run; a simulation never runs it. */
  readonly sideEffects: boolean;
  readonly defaults?: ConnectorDefaultsJson;
  readonly look?: ConnectorLookJson;
  /**
   * Checks the inputs of a node as the blueprint gives them (references not filled yet), for
   * `flowEngine.check`; answers the problem, or `undefined` when there is none.
   */
  readonly check?: (
    inputs: Readonly<Record<string, unknown>>,
    node: NodeJson,
  ) => string | undefined;
  /** The work of a step; every kind but a trigger has it. */
  readonly execute?: (ctx: ConnectorContext<I>) => Promise<ConnectorResult<O>> | ConnectorResult<O>;
  /** A trigger's listening; it answers how to stop. */
  readonly listen?: (ctx: ListenContext<O>) => Promise<() => Promise<void>>;
}

/**
 * Where the named tables of the `Lookup` and `DecisionTable` nodes are kept (`velo.tax.Rates@2`),
 * so several flows share a table that changes without touching them.
 */
export interface TableStore {
  /** The table of a name with its version, or `undefined`. */
  find(ref: string): Promise<unknown>;
}

/** A step asked of a connector by `flowConnectors.execute`. */
export interface ConnectorCall {
  readonly input?: unknown;
  /** Every `$config` value the flow has; the connector gets the ones it names. */
  readonly secrets?: Readonly<Record<string, string>>;
  readonly stepKey: string;
  readonly node?: NodeContext;
  /** Aborted when the try runs past its time limit; a signal that never aborts when missing. */
  readonly signal?: AbortSignal;
}

/** What a step answered: the port to leave by, the output, the node's state, a hold. */
export interface StepResult {
  readonly port: string;
  readonly output: unknown;
  readonly state?: unknown;
  readonly isHeld: boolean;
  readonly wait?: StepWait;
  readonly cancelUpstream?: boolean;
  readonly rounds?: Readonly<Record<string, number>>;
  readonly call?: StepCall;
}

/** The pool of the connectors the application attached. */
export interface FlowConnectors {
  /**
   * Adds a connector.
   * @throws {DeveloperError} `leyyo.flow.engine.invalid-connector` for a spec that breaks the rules
   * (an FQN, a version, a kind, ports, work of its kind); `leyyo.flow.engine.duplicate-connector`
   * for an `fqn@version` attached already.
   */
  attach<I, O>(spec: ConnectorSpec<I, O>): void;
  /** The connector of a reference (`velo.notify.SendEmail@2`), or `undefined`. */
  find(ref: string): ConnectorSpec | undefined;
  /** Every connector as an editor sees it, its schemas derived from its DTOs. */
  describe(): ConnectorDescriptorJson[];
  /**
   * Runs one step of a connector: checks its input, gives it its secrets, runs it, checks the port
   * and the output.
   * @throws {ValidationError} for an input or an output that breaks the rules of its DTO.
   * @throws {DeveloperError} `leyyo.flow.engine.unknown-connector`, `missing-secret`,
   * `unknown-port`, `not-executable` (a trigger).
   */
  execute(ref: string, call: ConnectorCall): Promise<StepResult>;
  /** The kind of a port of a connector or of a node's own port; `neutral` for an unknown one. */
  portKindOf(
    ref: string,
    port: string,
    nodePorts?: readonly { readonly name: string; readonly kind: string }[],
  ): string;
  /** Forgets every connector the application attached; the nodes of leyyo's own packages stay. Only for tests. */
  $testReset(): void;
}
