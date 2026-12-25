import { BaseError } from '@leyyo/core';
import type { BlueprintJson } from '@leyyo/flow-types';
import { blueprintGraph } from './blueprint-graph.ts';
import { StepOutputError } from './errors/step-output.error.ts';
import { flowMetrics } from './flow-metrics.ts';
import type {
  FlowRun,
  PendingCall,
  QueueEntry,
  RunCaller,
  RunError,
  StartOptions,
  WaitEntry,
} from './run-types.ts';
import { ownWaits } from './run-waits.ts';
import type { StepOutcome } from './step-runner.ts';
import type { StepResult } from './types.ts';

/** The fields of a run that only its driver holds. */
const UNLEASED = new Set(['owner', 'leaseUntil', 'takeOvers']);

/** What writing a step needs of the engine. */
interface WriteParts {
  /** Writes the run with its revision (`RunStore.update`). */
  save(run: FlowRun): Promise<FlowRun>;
  /** Wakes the run at the time of a wait; the recovery does it when this fails. */
  schedule(run: FlowRun, at: string): Promise<void>;
  fail(run: FlowRun, error: RunError): Promise<FlowRun>;
}

/** The shape of a new run. */
interface NewRun {
  readonly blueprint: BlueprintJson;
  readonly options: StartOptions;
  readonly id: string;
  readonly caller: RunCaller | undefined;
  readonly starts: readonly string[];
  readonly lease: { readonly owner?: string; readonly leaseUntil: string };
  /** The isolation it runs in; none when missing. */
  readonly isolation?: Readonly<Record<string, string>> | undefined;
  /** The pinned copy of the blueprint (`BlueprintStore.pin`). */
  readonly pinned?: string | undefined;
}

/** How a run is made and how a step's outcome is written into it. */
class RunWrites {
  /** A new run at its start nodes. */
  create(made: NewRun): FlowRun {
    const { blueprint, options, caller } = made;
    return {
      id: made.id,
      flow: `${blueprint.fqn}@${String(blueprint.version)}`,
      ...(made.pinned === undefined ? {} : { blueprint: made.pinned }),
      status: 'running',
      input: options.input ?? null,
      ctx: options.ctx ?? {},
      ...(made.isolation === undefined ? {} : { isolation: made.isolation }),
      settings: options.settings ?? {},
      outputs: {},
      queue: made.starts.map((node) => ({ node })),
      waits: [],
      states: {},
      visits: {},
      steps: 0,
      ...made.lease,
      ...(caller === undefined ? {} : { caller }),
      startedAt: new Date().toISOString(),
      revision: 1,
    };
  }

  /**
   * Writes what a step gave: its error edge, a hold, a wait, or its port's edges.
   * @throws {StepOutputError} for an output or a state that is no JSON.
   */
  async write(
    parts: WriteParts,
    target: {
      readonly run: FlowRun;
      readonly blueprint: BlueprintJson;
      readonly entry: QueueEntry;
    },
    outcome: StepOutcome,
  ): Promise<FlowRun> {
    const { run, blueprint, entry } = target;
    const nodeId = entry.node;
    const { output, state } = this._jsonOf(outcome, nodeId);
    flowMetrics.countStep(
      run.flow,
      blueprint.nodes.find((n) => n.id === nodeId),
      outcome,
    );
    if ('error' in outcome) {
      const hasErrorEdge = blueprint.edges.some(
        (e) => e.source === nodeId && e.sourcePort === 'error',
      );
      if (outcome.isDeveloper || !hasErrorEdge) {
        return parts.fail(run, outcome.error);
      }
      return parts.save({
        ...run,
        outputs: { ...run.outputs, [nodeId]: { error: outcome.error } },
        queue: [...run.queue, ...blueprintGraph.targets(blueprint, nodeId, 'error', entry.rounds)],
      });
    }
    const { call } = outcome;
    // The call is written with the step, so a process that dies before the start loses no callee.
    const calls =
      call === undefined ? {} : { calls: [...(run.calls ?? []), { node: nodeId, ...call }] };
    const states = outcome.state === undefined ? run.states : { ...run.states, [nodeId]: state };
    if (outcome.wait !== undefined) {
      const wait = this._waitOf(entry, outcome.wait);
      const saved = await parts.save({ ...run, ...calls, states, waits: [...run.waits, wait] });
      if (wait.until !== undefined) {
        await parts.schedule(saved, wait.until);
      }
      return saved;
    }
    if (outcome.isHeld) {
      return parts.save({ ...run, states });
    }
    const kept =
      outcome.cancelUpstream === true
        ? blueprintGraph.withoutUpstream(run, blueprint, nodeId)
        : run;
    return parts.save({
      ...kept,
      ...calls,
      states: outcome.state === undefined ? kept.states : { ...kept.states, [nodeId]: state },
      outputs: { ...run.outputs, [nodeId]: output },
      queue: [
        ...kept.queue,
        ...blueprintGraph.targets(blueprint, nodeId, outcome.port, outcome.rounds ?? entry.rounds),
      ],
    });
  }

  /**
   * The run let go by a process that stops: no owner and a lease that ended, so the recovery of
   * any pod takes it at once, whatever its clock says, and counts no take-over.
   */
  released(run: FlowRun): FlowRun {
    const free = Object.fromEntries(
      Object.entries(run).filter(([key]) => key !== 'owner'),
    ) as unknown as FlowRun;
    return { ...free, leaseUntil: new Date(0).toISOString() };
  }

  /**
   * The run without its owner, its lease and its count of take-overs: nobody drives a run that
   * waits or ended, and a step written ends the count.
   */
  unleased(run: FlowRun): FlowRun {
    return Object.fromEntries(
      Object.entries(run).filter(([key]) => !UNLEASED.has(key)),
    ) as unknown as FlowRun;
  }

  /** The run with these calls still to be started; without the field when there are none. */
  withCalls(run: FlowRun, calls: readonly PendingCall[]): FlowRun {
    const rest = Object.fromEntries(
      Object.entries(run).filter(([key]) => key !== 'calls'),
    ) as unknown as FlowRun;
    return calls.length === 0 ? rest : { ...rest, calls };
  }

  /** An output as JSON keeps it: a DTO's instance becomes a plain object. */
  json(value: unknown): unknown {
    return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);
  }

  /** The output and the state of a step as the run keeps them. */
  private _jsonOf(outcome: StepOutcome, step: string): { output: unknown; state: unknown } {
    if ('error' in outcome) {
      return { output: null, state: null };
    }
    try {
      return { output: this.json(outcome.output), state: this.json(outcome.state) };
    } catch (e) {
      throw new StepOutputError({ step, reason: BaseError.cast(e).message });
    }
  }

  private _waitOf(entry: QueueEntry, step: NonNullable<StepResult['wait']>): WaitEntry {
    const { delayMs, signal, onTime, onSignal } = step;
    const until = delayMs === undefined ? undefined : new Date(Date.now() + delayMs).toISOString();
    return {
      node: entry.node,
      ...(entry.from === undefined ? {} : { from: entry.from }),
      ...(entry.rounds === undefined ? {} : { rounds: entry.rounds }),
      ...(until === undefined ? {} : { until }),
      ...(signal === undefined ? {} : { signal }),
      ...ownWaits.firstCheck(step),
      onTime: onTime ?? 'default',
      onSignal: onSignal ?? 'default',
    };
  }
}

/** The one run writer of the package; never exported from it. */
export const runWrites = new RunWrites();
