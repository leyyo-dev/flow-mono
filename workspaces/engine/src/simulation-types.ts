import type { RunError } from './run-types.ts';
import type { RunStatus } from './run-status.ts';

/** What a node answers in a simulation instead of running: an output and a port, or an error. */
export interface NodeSample {
  readonly output?: unknown;
  /** The port to leave by; `default` when missing (`error` with `error`). */
  readonly port?: string;
  /** The error the step fails with: its name (an error's FQN) and message. */
  readonly error?: { readonly name: string; readonly message?: string };
}

/** What `flowEngine.simulate` takes besides the blueprint. */
export interface SimulateOptions {
  readonly input?: unknown;
  readonly ctx?: Readonly<Record<string, unknown>>;
  readonly settings?: Readonly<Record<string, unknown>>;
  /**
   * Named samples per node id; a list is consumed one per visit (a loop), its last one kept.
   * A node with a sample never runs.
   */
  readonly samples?: Readonly<
    Record<string, Readonly<Record<string, NodeSample | readonly NodeSample[]>>>
  >;
  /** The sample each node takes, by node id; the first sample of a node when missing. */
  readonly scenario?: Readonly<Record<string, string>>;
  /** The steps it may take; 1000 by default. */
  readonly maxSteps?: number;
}

/** A step of a simulation. */
export interface SimulationStep {
  readonly node: string;
  readonly visit: number;
  /** The input with its references filled; missing for a sampled step. */
  readonly input?: unknown;
  readonly port?: string;
  readonly output?: unknown;
  readonly error?: RunError;
  /** Whether a sample answered it. */
  readonly isSampled: boolean;
  /** Whether it waits (a time, a signal) instead of leaving by a port; it has no port then. */
  readonly isWaiting?: boolean;
}

/** What a simulation did: every step, the nodes it never reached, and what looked wrong. */
export interface Simulation {
  /** `waiting` when a node waits for a signal that no sample answers. */
  readonly status: RunStatus;
  readonly steps: readonly SimulationStep[];
  /** The outputs of the nodes, by id, as a run keeps them. */
  readonly outputs: Readonly<Record<string, unknown>>;
  readonly error?: RunError;
  /** The nodes the simulation never reached. */
  readonly unreached: readonly string[];
  /**
   * What looked wrong: samples that miss their connector's output schema or name a port the node
   * lacks, side effects with no sample, waits nobody answers.
   */
  readonly problems: readonly string[];
}
