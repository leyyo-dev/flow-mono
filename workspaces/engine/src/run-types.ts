import type { FlowIsolation } from './run-isolation.ts';
import type { FlowDelayer, FlowQueue } from '@leyyo/flow';
import type { BlueprintJson } from '@leyyo/flow-types';
import type { RunStatus } from './run-status.ts';
import type { SimulateOptions, Simulation, SimulationScenario } from './simulation-types.ts';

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

/**
 * What came for a run from outside its steps: a signal, the time of its waits, a task's answer or
 * the end of a called run. It is written into the run first and taken in one write with its effect,
 * so it is never lost and never taken twice (`docs/design.md`, "The inbox of a run").
 */
export interface InboxEntry {
  /** Tells the entry apart while it waits in the inbox. */
  readonly id: string;
  /** The signal whose waits it ends. */
  readonly signal?: { readonly name: string; readonly key: string };
  /** The time it came at (ISO 8601): it ends the waits whose time is up then, by `onTime`. */
  readonly at?: string;
  /** What the ended waits answer, as JSON keeps it. */
  readonly output?: unknown;
  /** The port the ended waits leave by; the wait's `onSignal` when missing. */
  readonly port?: string;
  /** A called run that failed: the node goes on by its `error` edge, else the run fails with it. */
  readonly error?: RunError;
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
  /**
   * The isolation values (the tenant) of the call that started the run, as `FlowIsolation` of
   * `FlowEngineParts` read them; every step of the run runs in them, wherever the run goes on.
   * Missing without an isolation.
   */
  readonly isolation?: Readonly<Record<string, string>>;
  /** Plain settings of the run, `$settings` of the references. */
  readonly settings: Readonly<Record<string, unknown>>;
  /** The last output of every node that ran, by node id. */
  readonly outputs: Readonly<Record<string, unknown>>;
  /** The nodes waiting to run, in order, each with the node whose edge led there. */
  readonly queue: readonly QueueEntry[];
  /** The nodes waiting for a time or a signal. */
  readonly waits: readonly WaitEntry[];
  /**
   * What came for the run while it was driven, not taken yet; its driver takes it before it lets
   * the run go. Missing when empty.
   */
  readonly inbox?: readonly InboxEntry[];
  /** What each node keeps for its next visits (a merge's arrivals), by node id. */
  readonly states: Readonly<Record<string, unknown>>;
  /** How many times each node ran; part of the step key, so a node in a loop gets a new key. */
  readonly visits: Readonly<Record<string, number>>;
  readonly steps: number;
  readonly error?: RunError;
  /** The process that drives the run while it is `running`. */
  readonly owner?: string;
  /**
   * Until when the owner holds the run (ISO 8601), renewed while a step runs; a run past it is
   * taken over by `recover`. A run handed to the queue has it without an owner: until when its job
   * may wait (`handOffMs`).
   */
  readonly leaseUntil?: string;
  /**
   * How many times `recover` took the run over from a driver that died since its last step was
   * written; past `maxTakeOvers` the run fails with `RunTakeOverLimitError`. Missing at 0.
   */
  readonly takeOvers?: number;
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
  /**
   * Resolves what the store is plugged into and checks it (a records store checks that its tables
   * exist); a store without one needs nothing. `FlowEngineHost` calls it once, when the
   * application gets ready (again for another store attached with `flowEngine.use`), so a store
   * that cannot run stops the start instead of the first run; a failed opening is tried again at
   * the next start.
   */
  open?(): Promise<void>;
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
  /**
   * How long a process holds a run it drives without renewing; 60000 by default. The lease is
   * renewed every third of it while a step runs, so a step may take longer.
   */
  readonly leaseMs?: number;
  /** How deep flows may call flows (`FlowCall`); 20 by default. */
  readonly maxCallDepth?: number;
  /**
   * How many times `recover` may take a run over from a driver that died on the same step; the
   * next time the run fails with `RunTakeOverLimitError`. 3 by default; `FLOW_ENGINE_MAX_TAKE_OVERS`
   * wins over it.
   */
  readonly maxTakeOvers?: number;
  /**
   * How long a step may take when its connector gives no `defaults.timeoutMs`, after which it fails
   * with `StepTimeoutError`; 60000 by default; `FLOW_ENGINE_STEP_TIMEOUT_MS` wins over it.
   */
  readonly stepTimeoutMs?: number;
  /**
   * With a queue: how long a run handed to it may wait for its job before `recover` takes the job
   * as lost and hands the run again; 900000 by default, far longer than `leaseMs`, so a backlog
   * does not hand a run twice. `FLOW_ENGINE_HAND_OFF_MS` wins over it.
   */
  readonly handOffMs?: number;
}

/**
 * The parts of the engine that are not stores, attached with `flowEngine.use`; each left out keeps
 * the one it had. The stores are attached by name, one registry per kind: `flowRunStores`,
 * `flowBlueprintStores`, `flowTaskStores` and `flowTableStores`.
 */
export interface FlowEngineParts {
  /** Wakes waiting runs at their time (`schedule(runId, at)`); timers of this process by default. */
  readonly delayer?: FlowDelayer;
  /**
   * Hands runs to a queue, so any pod of the service drives them (`drive(runId)` in its worker);
   * without one, the process that starts, signals, wakes or recovers a run drives it.
   */
  readonly queue?: FlowQueue;
  /** Reads a `$config` value; a connector gets only the keys it names. Never kept in a run. */
  readonly secrets?: (key: string) => string | undefined;
  /**
   * Keeps the isolation (the tenant) of the call that starts a run with the run and gives it back
   * to every step, so a run woken, signalled, taken over or driven by a queue's job never runs
   * without its tenant or in another one; none by default (`entityRunIsolation()` of
   * `@leyyo/flow-entity`).
   */
  readonly isolation?: FlowIsolation;
}

/** Runs flows. */
export interface FlowEngine {
  /**
   * Attaches the parts that are not stores: the delayer, the queue, the reader of secrets and the
   * isolation. The stores go through `flowRunStores` and its siblings.
   */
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
  /**
   * Goes on with the nodes of a run whose time is up at `now`; the delayer calls it. A call with
   * isolation values wakes only a run of the same (`find`).
   */
  wake(runId: string, now?: Date): Promise<FlowRun | undefined>;
  /** Ends the waits for a signal with its data; answers how many runs went on. */
  signal(name: string, key: string, data?: unknown): Promise<number>;
  /**
   * Takes over and drives the `running` runs whose owner died, and hands again the runs whose
   * queued job was lost; answers how many. A run taken over more than `maxTakeOvers` times on the
   * same step fails with `RunTakeOverLimitError` instead and is not counted.
   */
  recover(now?: Date, signal?: AbortSignal): Promise<number>;
  /**
   * Drives a `running` run that no live process holds: what a queue's worker calls. A run held
   * by another process, or not running, is answered as it is; a run of another isolation than the
   * call's as missing (`find`).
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
   * goes on by its `error` port with `RunCancelledError`. An ended run is answered as it is; a run
   * of another isolation than the call's is answered as missing and never stopped (`find`).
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
  /**
   * A run by its id, or `undefined`. With an isolation attached (`FlowEngineParts.isolation`) a
   * call with isolation values (a tenant) finds only a run of the same values, never one of
   * another tenant or one without any; a call without them (a job, the system) finds any run.
   */
  find(id: string): Promise<FlowRun | undefined>;
  /** Forgets the parts, the attached stores of every kind and the settings; only for tests. */
  $testReset(): void;
}
