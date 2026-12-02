import { runIsolation } from './run-isolation.ts';
import type { FlowDelayer } from '@leyyo/flow';
import type { BlueprintJson } from '@leyyo/flow-types';
import { blueprintGraph } from './blueprint-graph.ts';
import { flowMetrics } from './flow-metrics.ts';
import type {
  FlowRun,
  QueueEntry,
  RunCaller,
  RunError,
  StartOptions,
  WaitEntry,
} from './run-types.ts';
import type { StepOutcome } from './step-runner.ts';
import type { StepResult } from './types.ts';

/** The fields of a run that only its driver holds. */
const UNLEASED = new Set(['owner', 'leaseUntil', 'takeOvers']);

/** What writing a step needs of the engine. */
interface WriteParts {
  /** Writes the run with its revision (`RunStore.update`). */
  save(run: FlowRun): Promise<FlowRun>;
  readonly delayer: FlowDelayer;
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
}

/** How a run is made and how a step's outcome is written into it. */
class RunWrites {
  /** A new run at its start nodes. */
  create(made: NewRun): FlowRun {
    const { blueprint, options, caller } = made;
    return {
      id: made.id,
      flow: `${blueprint.fqn}@${String(blueprint.version)}`,
      status: 'running',
      input: options.input ?? null,
      ctx: options.ctx ?? {},
      ...this._isolationOf(),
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

  /** The isolation a new run keeps: that of the call that starts it (`runIsolation`). */
  private _isolationOf(): { isolation?: Readonly<Record<string, string>> } {
    const isolation = runIsolation.capture();
    return isolation === undefined ? {} : { isolation };
  }

  /** Writes what a step gave: its error edge, a hold, a wait, or its port's edges. */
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
        queue: [...run.queue, ...blueprintGraph.targets(blueprint, nodeId, 'error')],
      });
    }
    const states =
      outcome.state === undefined ? run.states : { ...run.states, [nodeId]: outcome.state };
    if (outcome.wait !== undefined) {
      const wait = this._waitOf(entry, outcome.wait);
      const saved = await parts.save({ ...run, states, waits: [...run.waits, wait] });
      if (wait.until !== undefined) {
        await parts.delayer.schedule(run.id, wait.until);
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
      states,
      outputs: { ...run.outputs, [nodeId]: this.json(outcome.output) },
      queue: [...kept.queue, ...blueprintGraph.targets(blueprint, nodeId, outcome.port)],
    });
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

  /** An output as JSON keeps it: a DTO's instance becomes a plain object. */
  json(value: unknown): unknown {
    return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);
  }

  private _waitOf(entry: QueueEntry, step: NonNullable<StepResult['wait']>): WaitEntry {
    const { delayMs, signal, onTime, onSignal } = step;
    const until = delayMs === undefined ? undefined : new Date(Date.now() + delayMs).toISOString();
    return {
      node: entry.node,
      ...(entry.from === undefined ? {} : { from: entry.from }),
      ...(until === undefined ? {} : { until }),
      ...(signal === undefined ? {} : { signal }),
      onTime: onTime ?? 'default',
      onSignal: onSignal ?? 'default',
    };
  }
}

/** The one run writer of the package; never exported from it. */
export const runWrites = new RunWrites();
