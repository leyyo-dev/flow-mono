import { randomUUID } from 'node:crypto';
import { DeveloperError, getFqn, logger } from '@leyyo/core';
import { flowRecoveries, timerDelayer, type FlowDelayer, type FlowQueue } from '@leyyo/flow';
import type { BlueprintJson, NodeJson } from '@leyyo/flow-types';
import { blueprintCheck } from './blueprint-check.ts';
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
  RunError,
  RunStore,
  StartOptions,
  WaitEntry,
} from './run-types.ts';
import { stepRunner, type StepOutcome } from './step-runner.ts';

const log = logger.named('leyyo.flow.engine.FlowEngine');
const MAX_STEPS = 1000;
const LEASE_MS = 60_000;

class FlowEngineImpl implements FlowEngine {
  /** The name of this process among the drivers of runs. */
  private readonly _owner = randomUUID();
  private _runs: RunStore = memoryRunStore();
  private _blueprints: BlueprintStore = memoryBlueprintStore();
  private _delayer: FlowDelayer = timerDelayer((id, at) => this.wake(id, new Date(at)));
  private _secrets: (key: string) => string | undefined = () => undefined;
  private _queue: FlowQueue | undefined;
  private _maxSteps = MAX_STEPS;
  private _leaseMs = LEASE_MS;

  use(parts: FlowEngineParts): void {
    this._runs = parts.runs ?? this._runs;
    this._blueprints = parts.blueprints ?? this._blueprints;
    this._delayer = parts.delayer ?? this._delayer;
    this._secrets = parts.secrets ?? this._secrets;
    this._queue = parts.queue ?? this._queue;
  }

  configure(options: FlowEngineOptions): void {
    this._maxSteps = options.maxSteps ?? this._maxSteps;
    this._leaseMs = options.leaseMs ?? this._leaseMs;
  }

  check(blueprint: BlueprintJson): void {
    blueprintCheck.check(blueprint);
  }

  async start(blueprint: BlueprintJson, options: StartOptions = {}): Promise<FlowRun> {
    const starts = blueprintCheck.check(blueprint);
    await this._blueprints.save(blueprint);
    const run: FlowRun = {
      id: randomUUID(),
      flow: `${blueprint.fqn}@${String(blueprint.version)}`,
      status: 'running',
      input: options.input ?? null,
      ctx: options.ctx ?? {},
      settings: options.settings ?? {},
      outputs: {},
      queue: starts.map((node) => ({ node })),
      waits: [],
      states: {},
      visits: {},
      steps: 0,
      ...this._handOff(),
      startedAt: new Date().toISOString(),
      revision: 1,
    };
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
    return this._resume(
      run,
      due,
      () => null,
      (w) => w.onTime,
    );
  }

  async signal(name: string, key: string, data: unknown = null): Promise<number> {
    let count = 0;
    for (const run of await this._runs.findWaiting({ name, key })) {
      const matched = run.waits.filter((w) => w.signal?.name === name && w.signal.key === key);
      await this._resume(
        run,
        matched,
        () => data,
        (w) => w.onSignal,
      );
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
        const taken = await this._runs.update({ ...this._unleased(stale), ...this._handOff() });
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
    const isHeld =
      run.owner !== undefined &&
      run.owner !== this._owner &&
      (run.leaseUntil ?? '') > new Date().toISOString();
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

  find(id: string): Promise<FlowRun | undefined> {
    return this._runs.find(id);
  }

  $testReset(): void {
    this._runs = memoryRunStore();
    this._blueprints = memoryBlueprintStore();
    this._delayer = timerDelayer((id, at) => this.wake(id, new Date(at)));
    this._secrets = () => undefined;
    this._queue = undefined;
    this._maxSteps = MAX_STEPS;
    this._leaseMs = LEASE_MS;
  }

  /** Ends the matched waits with an output and a port each, then drives the run again. */
  private async _resume(
    run: FlowRun,
    matched: readonly WaitEntry[],
    outputOf: (wait: WaitEntry) => unknown,
    portOf: (wait: WaitEntry) => string,
  ): Promise<FlowRun> {
    const blueprint = await this._blueprints.find(run.flow);
    const isOver = run.status === 'failed' || run.status === 'completed';
    if (blueprint === undefined || matched.length === 0 || isOver) {
      return run;
    }
    let outputs = run.outputs;
    let queue = run.queue;
    for (const wait of matched) {
      outputs = { ...outputs, [wait.node]: this._json(outputOf(wait)) };
      queue = [...queue, ...this._targets(blueprint, wait.node, portOf(wait))];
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

  /** Writes what a step gave: its error edge, a hold, a wait, or its port's edges. */
  private async _apply(
    run: FlowRun,
    blueprint: BlueprintJson,
    entry: QueueEntry,
    outcome: StepOutcome,
  ): Promise<FlowRun> {
    const nodeId = entry.node;
    if ('error' in outcome) {
      const hasErrorEdge = blueprint.edges.some(
        (e) => e.source === nodeId && e.sourcePort === 'error',
      );
      if (outcome.isDeveloper || !hasErrorEdge) {
        return this._fail(run, outcome.error);
      }
      return this._runs.update({
        ...run,
        outputs: { ...run.outputs, [nodeId]: { error: outcome.error } },
        queue: [...run.queue, ...this._targets(blueprint, nodeId, 'error')],
      });
    }
    const states =
      outcome.state === undefined ? run.states : { ...run.states, [nodeId]: outcome.state };
    if (outcome.wait !== undefined) {
      const { delayMs, signal, onTime, onSignal } = outcome.wait;
      const until =
        delayMs === undefined ? undefined : new Date(Date.now() + delayMs).toISOString();
      const wait: WaitEntry = {
        node: nodeId,
        ...(entry.from === undefined ? {} : { from: entry.from }),
        ...(until === undefined ? {} : { until }),
        ...(signal === undefined ? {} : { signal }),
        onTime: onTime ?? 'default',
        onSignal: onSignal ?? 'default',
      };
      const saved = await this._runs.update({ ...run, states, waits: [...run.waits, wait] });
      if (until !== undefined) {
        await this._delayer.schedule(run.id, until);
      }
      return saved;
    }
    if (outcome.isHeld) {
      return this._runs.update({ ...run, states });
    }
    const kept =
      outcome.cancelUpstream === true ? this._withoutUpstream(run, blueprint, nodeId) : run;
    return this._runs.update({
      ...kept,
      states,
      outputs: { ...run.outputs, [nodeId]: this._json(outcome.output) },
      queue: [...kept.queue, ...this._targets(blueprint, nodeId, outcome.port)],
    });
  }

  /**
   * The run without the queued and waiting nodes that lead to `nodeId` and that it does not lead
   * back to: the late branches of a round, stopped.
   */
  private _withoutUpstream(run: FlowRun, blueprint: BlueprintJson, nodeId: string): FlowRun {
    const downstream = this._reach(blueprint, nodeId, 'down');
    const upstream = this._reach(blueprint, nodeId, 'up');
    const isLate = (node: string): boolean => upstream.has(node) && !downstream.has(node);
    return {
      ...run,
      queue: run.queue.filter((e) => !isLate(e.node)),
      waits: run.waits.filter((w) => !isLate(w.node)),
    };
  }

  /** The nodes reachable from `start` along the edges (`down`) or against them (`up`). */
  private _reach(blueprint: BlueprintJson, start: string, way: 'up' | 'down'): Set<string> {
    const found = new Set<string>();
    const next = [start];
    for (let node = next.pop(); node !== undefined; node = next.pop()) {
      for (const e of blueprint.edges) {
        const [from, to] = way === 'down' ? [e.source, e.target] : [e.target, e.source];
        if (from === node && !found.has(to)) {
          found.add(to);
          next.push(to);
        }
      }
    }
    return found;
  }

  /** No step left: `waiting` while a node waits, else `completed`; the lease is let go. */
  private _settle(run: FlowRun): Promise<FlowRun> {
    const rest = this._unleased(run);
    return this._runs.update(
      run.waits.length > 0
        ? { ...rest, status: 'waiting' }
        : { ...rest, status: 'completed', finishedAt: new Date().toISOString() },
    );
  }

  private _fail(run: FlowRun, error: RunError): Promise<FlowRun> {
    log.error('a flow run failed', {
      run: run.id,
      flow: run.flow,
      error: error.name,
      node: error.node,
    });
    const rest = this._unleased(run);
    return this._runs.update({
      ...rest,
      // A failed run is over: its waits end with it, so no signal or time brings it back.
      waits: [],
      queue: [],
      status: 'failed',
      error,
      finishedAt: new Date().toISOString(),
    });
  }

  /** The run without its owner and lease: nobody drives a run that waits or ended. */
  private _unleased(run: FlowRun): FlowRun {
    return Object.fromEntries(
      Object.entries(run).filter(([key]) => key !== 'owner' && key !== 'leaseUntil'),
    ) as unknown as FlowRun;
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

  private _targets(blueprint: BlueprintJson, nodeId: string, port: string): QueueEntry[] {
    return blueprint.edges
      .filter((e) => e.source === nodeId && e.sourcePort === port)
      .map((e) => ({ node: e.target, from: nodeId }));
  }

  /** An output as JSON keeps it: a DTO's instance becomes a plain object. */
  private _json(value: unknown): unknown {
    return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);
  }
}

/** Runs flows: `flowEngine.start(blueprint, { input })`. */
export const flowEngine: FlowEngine = new FlowEngineImpl();

// The recovery host of @leyyo/flow takes over the engine's runs whose process died.
flowRecoveries.register('leyyo.flow.engine', (now) => flowEngine.recover(now));
