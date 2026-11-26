import type { FlowDelayer, FlowQueue } from '@leyyo/flow';
import type { BlueprintJson } from '@leyyo/flow-types';
import type { RunStatus } from './run-status.ts';
import type { SimulateOptions, Simulation, SimulationScenario } from './simulation-types.ts';
import type { TableStore } from './types.ts';

/** The error that ended a run or that an `error` edge carries: its class by FQN, its message. */
export interface RunError {
  /** The FQN of the error's class (`velo.notify.MailboxFullError`), else its class name. */
  readonly name: string;
  readonly message: string;
  /** The node it came from. */
  readonly node: string;
}

/** A node waiting to run, and the node whose edge led there (none at the start). */
export interface QueueEntry {
  readonly node: string;
  readonly from?: string;
}

/** A node that waits for a time, a signal or both. */
export interface WaitEntry {
  readonly node: string;
  readonly from?: string;
  /** When the time is up (ISO 8601, UTC). */
  readonly until?: string;
  /** The signal that ends the wait. */
  readonly signal?: { readonly name: string; readonly key: string };
  /** The port when the time is up. */
  readonly onTime: string;
  /** The port when the signal came. */
  readonly onSignal: string;
}

/** A run of a flow as the run store keeps it: one record, written once per step. */
export interface FlowRun {
  readonly id: string;
  /** The flow, `fqn@version`; a run keeps the version it started with. */
  readonly flow: string;
  readonly status: RunStatus;
  /** What the run started with, `$input` of the references. */
  readonly input: unknown;
  /** The context of the run, `$ctx` of the references (tenant, user, language, ...). */
  readonly ctx: Readonly<Record<string, unknown>>;
  /** Plain settings of the run, `$settings` of the references. */
  readonly settings: Readonly<Record<string, unknown>>;
  /** The last output of every node that ran, by node id. */
  readonly outputs: Readonly<Record<string, unknown>>;
  /** The nodes waiting to run, in order, each with the node whose edge led there. */
  readonly queue: readonly QueueEntry[];
  /** The nodes waiting for a time or a signal. */
  readonly waits: readonly WaitEntry[];
  /** What each node keeps for its next visits (a merge's arrivals), by node id. */
  readonly states: Readonly<Record<string, unknown>>;
  /** How many times each node ran; part of the step key, so a node in a loop gets a new key. */
  readonly visits: Readonly<Record<string, number>>;
  readonly steps: number;
  readonly error?: RunError;
  /** The process that drives the run while it is `running`. */
  readonly owner?: string;
  /** Until when the owner holds the run (ISO 8601); a run past it is taken over by `recover`. */
  readonly leaseUntil?: string;
  /** The run and node that called this run (`FlowCall`), how deep, and whether they wait for it. */
  readonly caller?: RunCaller;
  readonly startedAt: string;
  readonly finishedAt?: string;
  /** Moves on with every write; a write of another revision fails. */
  readonly revision: number;
}

/** The caller of a run started by a `FlowCall` node. */
export interface RunCaller {
  readonly run: string;
  readonly node: string;
  /** 1 for a run called by a run that nothing called. */
  readonly depth: number;
  /** Whether the caller waits for the end of this run. */
  readonly isWaiting: boolean;
}

/**
 * Where runs are kept; the application attaches it (`flowEngine.use`). A run is one record, so a
 * step's outputs, its queue and its counters are written together or not at all.
 */
export interface RunStore {
  insert(run: FlowRun): Promise<void>;
  find(id: string): Promise<FlowRun | undefined>;
  /**
   * Replaces the run when the stored one has `run.revision`; the stored copy gets the next one.
   * @throws {RunChangedError} when another write came first.
   */
  update(run: FlowRun): Promise<FlowRun>;
  /** The runs with a node waiting for the signal. */
  findWaiting(signal: { readonly name: string; readonly key: string }): Promise<FlowRun[]>;
  /** The `running` runs whose lease ended before `now` (ISO 8601): their owner died. */
  findStale(now: string): Promise<FlowRun[]>;
}

/** Where blueprints are kept, so a waiting or a taken-over run finds the version it started with. */
export interface BlueprintStore {
  save(blueprint: BlueprintJson): Promise<void>;
  /** The blueprint of a reference (`velo.shop.ConfirmOrder@3`), or `undefined`. */
  find(ref: string): Promise<BlueprintJson | undefined>;
  /**
   * The latest published version of a flow, for a `FlowCall` that names no version; a store
   * without it lets a call name a version only.
   */
  findLatest?(fqn: string): Promise<BlueprintJson | undefined>;
}

/** What `flowEngine.start` takes besides the blueprint. */
export interface StartOptions {
  readonly input?: unknown;
  readonly ctx?: Readonly<Record<string, unknown>>;
  readonly settings?: Readonly<Record<string, unknown>>;
}

/** Settings of the engine. */
export interface FlowEngineOptions {
  /** The steps a run may take before it fails (a loop that never ends); 1000 by default. */
  readonly maxSteps?: number;
  /** How long a process holds a run it drives; 60000 by default, longer than any step. */
  readonly leaseMs?: number;
  /** How deep flows may call flows (`FlowCall`); 20 by default. */
  readonly maxCallDepth?: number;
}

/** The parts the application attaches; each left out keeps the one in memory. */
export interface FlowEngineParts {
  readonly runs?: RunStore;
  readonly blueprints?: BlueprintStore;
  /** Wakes waiting runs at their time (`schedule(runId, at)`); timers of this process by default. */
  readonly delayer?: FlowDelayer;
  /**
   * Hands runs to a queue, so any pod of the service drives them (`drive(runId)` in its worker);
   * without one, the process that starts, signals, wakes or recovers a run drives it.
   */
  readonly queue?: FlowQueue;
  /** The named tables of `Lookup` and `DecisionTable`; none by default. */
  readonly tables?: TableStore;
  /** Reads a `$config` value; a connector gets only the keys it names. Never kept in a run. */
  readonly secrets?: (key: string) => string | undefined;
}

/** Runs flows. */
export interface FlowEngine {
  /** Attaches the stores, the delayer and the reader of secrets. */
  use(parts: FlowEngineParts): void;
  configure(options: FlowEngineOptions): void;
  /**
   * Checks a blueprint: unique node ids, attached connectors, edges between known nodes and ports,
   * a node to start from, triggers only at the start.
   * @throws {DeveloperError} `leyyo.flow.engine.invalid-blueprint` with the problem.
   */
  check(blueprint: BlueprintJson): void;
  /**
   * Keeps the blueprint and runs it from its start nodes until no step is left, every step left
   * waits, or a step fails; the run is written after every step. With a queue attached the run is
   * handed to it and answered `running`.
   * @throws {DeveloperError} `leyyo.flow.engine.invalid-blueprint`.
   */
  start(blueprint: BlueprintJson, options?: StartOptions): Promise<FlowRun>;
  /** Goes on with the nodes of a run whose time is up at `now`; the delayer calls it. */
  wake(runId: string, now?: Date): Promise<FlowRun | undefined>;
  /** Ends the waits for a signal with its data; answers how many runs went on. */
  signal(name: string, key: string, data?: unknown): Promise<number>;
  /** Takes over and drives the `running` runs whose owner died; answers how many. */
  recover(now?: Date): Promise<number>;
  /**
   * Drives a `running` run that no live process holds: what a queue's worker calls. A run held
   * by another process, or not running, is answered as it is.
   */
  drive(runId: string): Promise<FlowRun | undefined>;
  /**
   * Keeps the blueprint and lets its triggers listen: now when the engine listens, else when the
   * application is ready (`FlowTriggerHost`); each emit of a trigger starts a run with its output.
   * A new activation of the same version replaces the old one.
   * @throws {DeveloperError} `leyyo.flow.engine.invalid-blueprint`.
   */
  activate(blueprint: BlueprintJson): Promise<void>;
  /** Stops the triggers of a flow (`fqn@version`). */
  deactivate(ref: string): Promise<void>;
  /**
   * Checks the flows a blueprint calls (`FlowCall` with a fixed `flow`), and theirs: each is kept,
   * and none calls back into the chain; what to run before publishing a flow.
   * @throws {DeveloperError} `leyyo.flow.engine.unknown-flow` for a callee that is not kept,
   * `leyyo.flow.engine.call-cycle` for a chain that comes back.
   */
  checkCalls(blueprint: BlueprintJson): Promise<void>;
  /**
   * Everything a flow is checked for before it is published: `check`, `checkCalls`, and every
   * button of a task leading somewhere.
   * @throws {DeveloperError} `leyyo.flow.engine.invalid-blueprint`, `unknown-flow`, `call-cycle`,
   * `unconnected-port`.
   */
  checkPublishing(blueprint: BlueprintJson): Promise<void>;
  /**
   * Stops a run that has not ended (`cancelled`) and the runs it waits for; a caller waiting for it
   * goes on by its `error` port with `RunCancelledError`. An ended run is answered as it is.
   */
  cancel(runId: string): Promise<FlowRun | undefined>;
  /**
   * Runs a flow without its side effects (`docs/design.md` 4.4): a store in memory of its own,
   * samples instead of the nodes with side effects (or the first `examples` of their output schema),
   * waits with a time passed at once, secrets never read; answers the trace.
   * @throws {DeveloperError} `leyyo.flow.engine.invalid-blueprint`; `unknown-sample` for a scenario
   * that names a sample the node does not have.
   */
  simulate(blueprint: BlueprintJson, options?: SimulateOptions): Promise<Simulation>;
  /**
   * The scenarios that try every failure the samples give: one per sample that leaves by a port
   * of a negative or error kind, or fails; for `simulate({ samples, scenario })` each, in CI.
   */
  scenarios(
    blueprint: BlueprintJson,
    samples: NonNullable<SimulateOptions['samples']>,
  ): SimulationScenario[];
  /** A run by its id, or `undefined`. */
  find(id: string): Promise<FlowRun | undefined>;
  /** Forgets the parts and the settings; only for tests. */
  $testReset(): void;
}
