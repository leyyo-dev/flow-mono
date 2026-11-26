import { randomUUID } from 'node:crypto';
import { DeveloperError, getFqn, logger } from '@leyyo/core';
import { flowRecoveries, timerDelayer, type FlowDelayer, type FlowQueue } from '@leyyo/flow';
import type { BlueprintJson, NodeJson } from '@leyyo/flow-types';
import { blueprintCheck } from './blueprint-check.ts';
import { blueprintGraph } from './blueprint-graph.ts';
import { engineHost } from './engine-host.ts';
import { flowCalls } from './flow-calls.ts';
import { flowMetrics } from './flow-metrics.ts';
import { flowSimulator } from './flow-simulator.ts';
import { flowTasks } from './flow-tasks.ts';
import { flowTriggers } from './flow-triggers.ts';
import { RunChangedError } from './errors/run-changed.error.ts';
import { RunStepLimitError } from './errors/run-step-limit.error.ts';
import { memoryBlueprintStore, memoryRunStore } from './memory-run-store.ts';
import type {
  BlueprintStore,
  FlowEngine,
  FlowEngineOptions,
  FlowEngineParts,
  FlowRun,
  QueueEntry,
  RunCaller,
  RunError,
  RunStore,
  StartOptions,
  WaitEntry,
} from './run-types.ts';
import { runWrites } from './run-writes.ts';
import type { SimulateOptions, Simulation, SimulationScenario } from './simulation-types.ts';
import { waitEnds } from './wait-ends.ts';
import { tableNodes } from './table-nodes.ts';
import { stepRunner, type StepOutcome } from './step-runner.ts';

const log = logger.named('leyyo.flow.engine.FlowEngine');
const MAX_STEPS = 1000;
const LEASE_MS = 60_000;
const MAX_CALL_DEPTH = 20;

class FlowEngineImpl implements FlowEngine {
  /** The name of this process among the drivers of runs. */
  private readonly _owner = randomUUID();
  private _runs: RunStore = memoryRunStore();
  private _blueprints: BlueprintStore = memoryBlueprintStore();
  private _delayer: FlowDelayer = timerDelayer((id, at) => this.wake(id, new Date(at)));
  private _secrets: (key: string) => string | undefined = () => undefined;
  private _queue: FlowQueue | undefined;
  /** The runs this process drives now. */
  private readonly _driving = new Set<string>();
  private _maxSteps = MAX_STEPS;
  private _leaseMs = LEASE_MS;
  private _maxCallDepth = MAX_CALL_DEPTH;

  constructor() {
    engineHost.bind({
      runs: () => this._runs,
      blueprints: () => this._blueprints,
      maxCallDepth: () => this._maxCallDepth,
      startRun: (blueprint, options, id, caller) => this._startRun(blueprint, options, id, caller),
      resume: (run, wait, output, port) => this._resume(run, [wait], () => ({ output, port })),
      fail: (run, error) => this._fail(run, error),
    });
  }

  use(parts: FlowEngineParts): void {
    this._runs = parts.runs ?? this._runs;
    this._blueprints = parts.blueprints ?? this._blueprints;
    this._delayer = parts.delayer ?? this._delayer;
    this._secrets = parts.secrets ?? this._secrets;
    this._queue = parts.queue ?? this._queue;
    tableNodes.use(parts.tables);
  }

  configure(options: FlowEngineOptions): void {
    this._maxSteps = options.maxSteps ?? this._maxSteps;
    this._leaseMs = options.leaseMs ?? this._leaseMs;
    this._maxCallDepth = options.maxCallDepth ?? this._maxCallDepth;
  }

  check(blueprint: BlueprintJson): void {
    blueprintCheck.check(blueprint);
  }

  start(blueprint: BlueprintJson, options: StartOptions = {}): Promise<FlowRun> {
    return this._startRun(blueprint, options, randomUUID(), undefined);
  }

  simulate(blueprint: BlueprintJson, options: SimulateOptions = {}): Promise<Simulation> {
    return flowSimulator.run(blueprint, options);
  }

  scenarios(
    blueprint: BlueprintJson,
    samples: NonNullable<SimulateOptions['samples']>,
  ): SimulationScenario[] {
    return flowSimulator.scenarios(blueprint, samples);
  }

  checkCalls(blueprint: BlueprintJson): Promise<void> {
    return flowCalls.check(blueprint);
  }

  async checkPublishing(blueprint: BlueprintJson): Promise<void> {
    blueprintCheck.check(blueprint);
    blueprintCheck.checkConnected(blueprint);
    await flowCalls.check(blueprint);
  }

  cancel(runId: string): Promise<FlowRun | undefined> {
    return flowCalls.cancel(runId);
  }

  /** Keeps the blueprint and runs a new run of it, with its id and its caller (`FlowCall`). */
  private async _startRun(
    blueprint: BlueprintJson,
    options: StartOptions,
    id: string,
    caller: RunCaller | undefined,
  ): Promise<FlowRun> {
    const starts = blueprintCheck.check(blueprint);
    await blueprintCheck.keep(this._blueprints, blueprint);
    const run = runWrites.create({
      blueprint,
      options,
      id,
      caller,
      starts,
      lease: this._handOff(),
    });
    await this._runs.insert(run);
    return this._continue(run, blueprint);
  }

  async wake(runId: string, now = new Date()): Promise<FlowRun | undefined> {
    const run = await this._runs.find(runId);
    if (run === undefined) {
      return undefined;
    }
    const at = now.toISOString();
    const due = run.waits.filter((w) => w.until !== undefined && w.until <= at);
    if (due.length === 0) {
      return run;
    }
    await waitEnds.ended(due, 'time');
    return this._resume(run, due, (w) => ({ output: null, port: w.onTime }));
  }

  async signal(name: string, key: string, data: unknown = null): Promise<number> {
    let count = 0;
    for (const run of await this._runs.findWaiting({ name, key })) {
      const matched = run.waits.filter((w) => w.signal?.name === name && w.signal.key === key);
      await this._resume(run, matched, (w) => ({ output: data, port: w.onSignal }));
      count++;
    }
    return count;
  }

  async recover(now = new Date()): Promise<number> {
    let count = 0;
    for (const stale of await this._runs.findStale(now.toISOString())) {
      const blueprint = await this._blueprints.find(stale.flow);
      if (blueprint === undefined) {
        log.error('a run cannot be taken over: its blueprint is not kept', { run: stale.id });
        continue;
      }
      try {
        const taken = await this._runs.update({ ...runWrites.unleased(stale), ...this._handOff() });
        log.info('a run is taken over from a process that stopped', { run: taken.id });
        await this._continue(taken, blueprint);
        count++;
      } catch (e) {
        if (!(e instanceof RunChangedError)) {
          throw e;
        }
      }
    }
    return count;
  }

  async drive(runId: string): Promise<FlowRun | undefined> {
    const run = await this._runs.find(runId);
    if (run?.status !== 'running') {
      return run;
    }
    const isHeldElsewhere =
      run.owner !== undefined &&
      run.owner !== this._owner &&
      (run.leaseUntil ?? '') > new Date().toISOString();
    // A second job of the same run on this pod while it is driven here is left out too.
    const isHeld = isHeldElsewhere || this._driving.has(runId);
    const blueprint = await this._blueprints.find(run.flow);
    if (isHeld || blueprint === undefined) {
      return run;
    }
    try {
      return await this._drive(await this._runs.update({ ...run, ...this._lease() }), blueprint);
    } catch (e) {
      if (e instanceof RunChangedError) {
        return this._runs.find(runId);
      }
      throw e;
    }
  }

  async activate(blueprint: BlueprintJson): Promise<void> {
    await blueprintCheck.keep(this._blueprints, blueprint);
    await flowTriggers.activate(blueprint);
  }

  deactivate(ref: string): Promise<void> {
    return flowTriggers.deactivate(ref);
  }

  /** A `$config` value for the triggers. */
  secret(key: string): string | undefined {
    return this._secrets(key);
  }

  find(id: string): Promise<FlowRun | undefined> {
    return this._runs.find(id);
  }

  $testReset(): void {
    this._runs = memoryRunStore();
    this._blueprints = memoryBlueprintStore();
    this._delayer = timerDelayer((id, at) => this.wake(id, new Date(at)));
    this._secrets = () => undefined;
    this._queue = undefined;
    flowTriggers.$testReset();
    flowTasks.$testReset();
    tableNodes.$testReset();
    this._maxSteps = MAX_STEPS;
    this._leaseMs = LEASE_MS;
    this._maxCallDepth = MAX_CALL_DEPTH;
  }

  /** Ends the matched waits with an output and a port each, then drives the run again. */
  private async _resume(
    run: FlowRun,
    matched: readonly WaitEntry[],
    answer: (wait: WaitEntry) => { readonly output: unknown; readonly port: string },
  ): Promise<FlowRun> {
    const blueprint = await this._blueprints.find(run.flow);
    const isOver = run.status !== 'running' && run.status !== 'waiting';
    if (blueprint === undefined || matched.length === 0 || isOver) {
      return run;
    }
    let outputs = run.outputs;
    let queue = run.queue;
    for (const wait of matched) {
      const { output, port } = answer(wait);
      outputs = { ...outputs, [wait.node]: runWrites.json(output) };
      queue = [...queue, ...blueprintGraph.targets(blueprint, wait.node, port)];
    }
    try {
      const resumed = await this._runs.update({
        ...run,
        status: 'running',
        outputs,
        queue,
        waits: run.waits.filter((w) => !matched.includes(w)),
        ...this._handOff(),
      });
      return await this._continue(resumed, blueprint);
    } catch (e) {
      if (e instanceof RunChangedError) {
        return (await this._runs.find(run.id)) ?? run;
      }
      throw e;
    }
  }

  /** Runs steps while the run is `running`; stops when another process took it over. */
  private async _drive(start: FlowRun, blueprint: BlueprintJson): Promise<FlowRun> {
    const nodes = new Map(blueprint.nodes.map((n) => [n.id, n]));
    let run = start;
    this._driving.add(start.id);
    try {
      while (run.status === 'running') {
        run = await this._step(run, blueprint, nodes);
      }
      return run;
    } catch (e) {
      if (e instanceof RunChangedError) {
        log.info('a run was taken over by another process; this one stops', { run: run.id });
        return (await this._runs.find(run.id)) ?? run;
      }
      throw e;
    } finally {
      this._driving.delete(start.id);
    }
  }

  /** Runs the next node of the queue and writes the run; ends it when nothing is left. */
  private async _step(
    run: FlowRun,
    blueprint: BlueprintJson,
    nodes: ReadonlyMap<string, NodeJson>,
  ): Promise<FlowRun> {
    const [entry, ...rest] = run.queue;
    if (entry === undefined) {
      return this._settle(run);
    }
    if (run.steps >= this._maxSteps) {
      const limit = new RunStepLimitError({ id: run.id, maxSteps: this._maxSteps });
      return this._fail(run, {
        name: getFqn(RunStepLimitError) ?? RunStepLimitError.name,
        message: limit.message,
        node: entry.node,
      });
    }
    const node = nodes.get(entry.node);
    if (node === undefined) {
      return this._fail(run, {
        name: getFqn(DeveloperError) ?? DeveloperError.name,
        message: `The queue names the node ${entry.node}, which the blueprint does not have`,
        node: entry.node,
      });
    }
    const visit = (run.visits[node.id] ?? 0) + 1;
    const outcome = await stepRunner.run(run, {
      node,
      visit,
      incoming: blueprint.edges.filter((e) => e.target === node.id).length,
      from: entry.from,
      secrets: this._secrets,
    });
    const next: FlowRun = {
      ...run,
      queue: rest,
      visits: { ...run.visits, [node.id]: visit },
      steps: run.steps + 1,
      ...this._lease(),
    };
    return this._apply(next, blueprint, entry, outcome);
  }

  /**
   * Writes what a step gave; a call (`FlowCall`) is refused or started after the write, and the run
   * is read again, since a callee that ended at once has already handed its end back.
   */
  private async _apply(
    run: FlowRun,
    blueprint: BlueprintJson,
    entry: QueueEntry,
    outcome: StepOutcome,
  ): Promise<FlowRun> {
    const call = 'error' in outcome ? undefined : outcome.call;
    if (call === undefined) {
      return this._write({ run, blueprint, entry }, outcome);
    }
    const refusal = await flowCalls.refuse(run, call);
    if (refusal !== undefined) {
      const { isDeveloper, ...error } = refusal;
      return this._write(
        { run, blueprint, entry },
        {
          error: { ...error, node: entry.node },
          isDeveloper,
        },
      );
    }
    const saved = await this._write({ run, blueprint, entry }, outcome);
    await flowCalls.start(saved, entry.node, call);
    return (await this._runs.find(saved.id)) ?? saved;
  }

  private _write(
    target: {
      readonly run: FlowRun;
      readonly blueprint: BlueprintJson;
      readonly entry: QueueEntry;
    },
    outcome: StepOutcome,
  ): Promise<FlowRun> {
    return runWrites.write(
      { runs: this._runs, delayer: this._delayer, fail: (run, error) => this._fail(run, error) },
      target,
      outcome,
    );
  }

  /** No step left: `waiting` while a node waits, else `completed`; the lease is let go. */
  private async _settle(run: FlowRun): Promise<FlowRun> {
    const rest = runWrites.unleased(run);
    if (run.waits.length > 0) {
      return this._runs.update({ ...rest, status: 'waiting' });
    }
    flowMetrics.finished(run.flow, 'completed');
    const done = await this._runs.update({
      ...rest,
      status: 'completed',
      finishedAt: new Date().toISOString(),
    });
    await flowCalls.ended(done);
    return done;
  }

  private async _fail(run: FlowRun, error: RunError): Promise<FlowRun> {
    flowMetrics.finished(run.flow, 'failed');
    log.error('a flow run failed', {
      run: run.id,
      flow: run.flow,
      error: error.name,
      node: error.node,
    });
    const failed = await this._runs.update({
      ...runWrites.unleased(run),
      // A failed run is over: its waits end with it, so no signal or time brings it back.
      waits: [],
      queue: [],
      status: 'failed',
      error,
      finishedAt: new Date().toISOString(),
    });
    await waitEnds.ended(run.waits, 'over');
    await flowCalls.ended(failed);
    return failed;
  }

  /** Drives the run here, or hands it to the queue, whose worker drives it on any pod. */
  private async _continue(run: FlowRun, blueprint: BlueprintJson): Promise<FlowRun> {
    if (this._queue === undefined) {
      return this._drive(run, blueprint);
    }
    await this._queue.push(run.id);
    return run;
  }

  /**
   * The lease of a run about to be driven: this process's, or, with a queue, no owner and a time
   * after which the recovery hands it to the queue again (a job that was lost).
   */
  private _handOff(): { owner?: string; leaseUntil: string } {
    return this._queue === undefined
      ? this._lease()
      : { leaseUntil: new Date(Date.now() + this._leaseMs).toISOString() };
  }

  /** This process holds the run for `leaseMs` more. */
  private _lease(): { owner: string; leaseUntil: string } {
    return { owner: this._owner, leaseUntil: new Date(Date.now() + this._leaseMs).toISOString() };
  }
}

const flowEngineImpl = new FlowEngineImpl();
/** Runs flows: `flowEngine.start(blueprint, { input })`. */
export const flowEngine: FlowEngine = flowEngineImpl;
flowTriggers.bind(flowEngineImpl);

// The recovery host of @leyyo/flow takes over the engine's runs whose process died.
flowRecoveries.register('leyyo.flow.engine', (now) => flowEngine.recover(now));
