import { randomUUID } from 'node:crypto';
import { logger } from '@leyyo/core';
import { flowRecoveries, timerDelayer, type FlowDelayer, type FlowQueue } from '@leyyo/flow';
import type { BlueprintJson, NodeJson } from '@leyyo/flow-types';
import { blueprintCheck } from './blueprint-check.ts';
import { engineHost } from './engine-host.ts';
import { EngineSettings } from './engine-settings.ts';
import { flowCalls } from './flow-calls.ts';
import { flowMetrics } from './flow-metrics.ts';
import { flowSimulator } from './flow-simulator.ts';
import { flowTasks } from './flow-tasks.ts';
import { flowTriggers } from './flow-triggers.ts';
import { RunChangedError } from './errors/run-changed.error.ts';
import { LeaseHeartbeat } from './lease-heartbeat.ts';
import {
  flowBlueprintStores,
  flowRunStores,
  flowTableStores,
  flowTaskStores,
} from './flow-stores.ts';
import { runInbox } from './run-inbox.ts';
import { runProblems } from './run-problems.ts';
import type {
  BlueprintStore,
  FlowEngine,
  FlowEngineOptions,
  FlowEngineParts,
  FlowRun,
  InboxEntry,
  QueueEntry,
  RunCaller,
  RunError,
  RunStore,
  StartOptions,
} from './run-types.ts';
import { runWrites } from './run-writes.ts';
import type { SimulateOptions, Simulation, SimulationScenario } from './simulation-types.ts';
import { waitEnds } from './wait-ends.ts';
import './table-nodes.ts';
import { runIsolation } from './run-isolation.ts';
import { runStoreOpening } from './run-store-opening.ts';
import { stepRunner, type StepOutcome } from './step-runner.ts';

const log = logger.named('leyyo.flow.engine.FlowEngine');
/** How often a queue's job tries again to take a run whose inbox grew meanwhile. */
const DRIVE_TRIES = 5;

/** A step's write: the run as the step left it, the run it read, the blueprint, the queue entry. */
interface StepTarget {
  readonly run: FlowRun;
  readonly base: FlowRun;
  readonly blueprint: BlueprintJson;
  readonly entry: QueueEntry;
}

class FlowEngineImpl implements FlowEngine {
  /** The name of this process among the drivers of runs. */
  private readonly _owner = randomUUID();
  private _delayer: FlowDelayer = timerDelayer((id, at) => this.wake(id, new Date(at)));
  private _secrets: (key: string) => string | undefined = () => undefined;
  private _queue: FlowQueue | undefined;
  /** The runs this process drives now. */
  private readonly _driving = new Set<string>();
  private readonly _settings = new EngineSettings();

  constructor() {
    engineHost.bind({
      runs: () => this._runs,
      blueprints: () => this._blueprints,
      maxCallDepth: () => this._settings.maxCallDepth,
      startRun: (blueprint, options, id, caller) => this._startRun(blueprint, options, id, caller),
      deliver: (runId, entry) => this._deliver(runId, { id: randomUUID(), ...entry }),
    });
  }

  /** The run store `main` (`flowRunStores`); a memory one is made when none is attached. */
  private get _runs(): RunStore {
    return flowRunStores.get();
  }

  /**
   * The opening of a run store `main` attached after the host's hook, while it runs (record-39);
   * `undefined` otherwise, so a call on an open store reads one number and waits for nothing. The
   * calls that reach the run store first wait for it: the collections of a records store are made
   * before its first run is written. It never rejects; the host logs a failed opening (or stops
   * the start on it), and the call then meets the store as a later call would.
   */
  private get _opening(): Promise<void> | undefined {
    return runStoreOpening.watch.pending();
  }

  /** The blueprint store `main` (`flowBlueprintStores`). */
  private get _blueprints(): BlueprintStore {
    return flowBlueprintStores.get();
  }

  use(parts: FlowEngineParts): void {
    this._delayer = parts.delayer ?? this._delayer;
    this._secrets = parts.secrets ?? this._secrets;
    this._queue = parts.queue ?? this._queue;
    runIsolation.use(parts.isolation);
  }

  configure(options: FlowEngineOptions): void {
    this._settings.configure(options);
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

  async cancel(runId: string): Promise<FlowRun | undefined> {
    // A run of another tenant is answered as missing, never stopped.
    return (await this.find(runId)) && flowCalls.cancel(runId);
  }

  /** Keeps the blueprint and runs a new run of it, with its id and its caller (`FlowCall`). */
  private async _startRun(
    blueprint: BlueprintJson,
    options: StartOptions,
    id: string,
    caller: RunCaller | undefined,
  ): Promise<FlowRun> {
    const starts = blueprintCheck.check(blueprint);
    const opening = this._opening;
    if (opening !== undefined) {
      await opening;
    }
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

  async wake(id: string, now = new Date()): Promise<FlowRun | undefined> {
    // A run of another tenant is answered as missing, never woken from its call.
    return (await this.find(id)) && this._deliver(id, { id: randomUUID(), at: now.toISOString() });
  }

  async signal(name: string, key: string, data: unknown = null): Promise<number> {
    let count = 0;
    const output = runWrites.json(data);
    const opening = this._opening;
    if (opening !== undefined) {
      await opening;
    }
    for (const run of await this._runs.findWaiting({ name, key })) {
      await this._deliver(run.id, { id: randomUUID(), signal: { name, key }, output });
      count++;
    }
    return count;
  }

  async recover(now = new Date(), signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const opening = this._opening;
    if (opening !== undefined) {
      await opening;
    }
    // Without an attached run store there is nothing to take over; none is made for it.
    const runs = flowRunStores.find();
    if (runs === undefined) {
      return 0;
    }
    let count = 0;
    for (const stale of await runs.findStale(now.toISOString())) {
      signal?.throwIfAborted();
      const blueprint = await this._blueprints.find(stale.flow);
      signal?.throwIfAborted();
      if (blueprint === undefined) {
        log.error('a run cannot be taken over: its blueprint is not kept', { run: stale.id });
        continue;
      }
      // A run handed to the queue (no owner) lost its job; no driver died on it.
      const takeOvers = (stale.takeOvers ?? 0) + (stale.owner === undefined ? 0 : 1);
      try {
        const maxTakeOvers = this._settings.maxTakeOvers;
        if (takeOvers > maxTakeOvers) {
          await this._fail(stale, runProblems.takeOverOf(stale, maxTakeOvers));
          continue;
        }
        const taken = await this._runs.update({
          ...runWrites.unleased(stale),
          ...this._handOff(),
          ...(takeOvers === 0 ? {} : { takeOvers }),
        });
        log.info('a run is taken over from a process that stopped', { run: taken.id, takeOvers });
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
    const opening = this._opening;
    if (opening !== undefined) {
      await opening;
    }
    for (let attempt = 1; ; attempt++) {
      // A run of another tenant is answered as missing, never driven from its call.
      const run = runIsolation.own(await this._runs.find(runId));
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
        // Another write came first: an entry added to its inbox (read it again), or another job.
        if (!(e instanceof RunChangedError)) {
          throw e;
        }
        if (attempt >= DRIVE_TRIES) {
          // The job gives up; a new one tries again instead of waiting for the recovery.
          await this._queue?.push(runId);
          return this._runs.find(runId);
        }
      }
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

  async find(id: string): Promise<FlowRun | undefined> {
    const opening = this._opening;
    if (opening !== undefined) {
      await opening;
    }
    // Read by id in the call's isolation (finding 11b-41): a run of another tenant is missing.
    return runIsolation.own(await this._runs.find(id));
  }

  $testReset(): void {
    flowRunStores.$testReset();
    flowBlueprintStores.$testReset();
    flowTaskStores.$testReset();
    flowTableStores.$testReset();
    this._delayer = timerDelayer((id, at) => this.wake(id, new Date(at)));
    this._secrets = () => undefined;
    this._queue = undefined;
    flowTriggers.$testReset();
    flowTasks.$testReset();
    runIsolation.$testReset();
    this._settings.reset();
  }

  /**
   * Writes an entry into the run's inbox and takes it. A waiting run takes it at once, in the write
   * that ends its waits; a running run keeps it for its driver (here, on another pod, or the
   * recovery), which takes it before it lets the run go. Another write first means reading the run
   * again; the entry is taken once, under the run's revision.
   */
  private async _deliver(runId: string, entry: InboxEntry): Promise<FlowRun | undefined> {
    const opening = this._opening;
    if (opening !== undefined) {
      await opening;
    }
    for (;;) {
      const run = await this._runs.find(runId);
      if (run === undefined || (run.status !== 'running' && run.status !== 'waiting')) {
        return run;
      }
      // A time that ends no wait brings nothing; a signal may come before its wait is written.
      const isIdle = entry.at !== undefined || run.status === 'waiting';
      if (isIdle && runInbox.matched(run, entry).length === 0) {
        return run;
      }
      try {
        if (run.status === 'running') {
          return await this._runs.update(runInbox.added(run, entry));
        }
        const blueprint = await this._blueprints.find(run.flow);
        if (blueprint === undefined) {
          log.error('a run cannot go on: its blueprint is not kept', { run: run.id });
          return run;
        }
        return await this._take(runInbox.added(run, entry), blueprint);
      } catch (e) {
        if (!(e instanceof RunChangedError)) {
          throw e;
        }
      }
    }
  }

  /**
   * Takes the inbox of a run: a waiting run goes on (`base` missing), or its driver goes on with the
   * waits it ends in this drive (`base`, the run it read).
   */
  private async _take(run: FlowRun, blueprint: BlueprintJson, base?: FlowRun): Promise<FlowRun> {
    const taken = runInbox.take(run, blueprint);
    await waitEnds.ended(taken.timed, 'time');
    if (taken.failure !== undefined) {
      return this._fail(taken.run, taken.failure, base);
    }
    if (base !== undefined) {
      return runInbox.save(this._runs, { ...taken.run, ...this._lease() }, base);
    }
    const woken = await this._runs.update({ ...taken.run, status: 'running', ...this._handOff() });
    return this._continue(woken, blueprint);
  }

  /** Runs steps until the run ends, another driver takes it over or a renewal is unconfirmed. */
  private async _drive(start: FlowRun, blueprint: BlueprintJson): Promise<FlowRun> {
    const nodes = new Map(blueprint.nodes.map((n) => [n.id, n]));
    let run = start;
    this._driving.add(start.id);
    try {
      while (run.status === 'running') {
        const next = await this._step(run, blueprint, nodes);
        if (next === undefined) {
          return run;
        }
        run = next;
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

  /** Runs the next node and writes its outcome once the lease renewal has settled. */
  private async _step(
    run: FlowRun,
    blueprint: BlueprintJson,
    nodes: ReadonlyMap<string, NodeJson>,
  ): Promise<FlowRun | undefined> {
    const [entry, ...rest] = run.queue;
    if (entry === undefined) {
      // What came meanwhile is taken before the run may wait or end.
      return (run.inbox ?? []).length > 0 ? this._take(run, blueprint, run) : this._settle(run);
    }
    const node = nodes.get(entry.node);
    if (node === undefined || run.steps >= this._settings.maxSteps) {
      return this._fail(run, runProblems.stepOf(run, entry, this._settings.maxSteps), run);
    }
    const visit = (run.visits[node.id] ?? 0) + 1;
    const beat = { runs: this._runs, lease: () => this._lease(), leaseMs: this._settings.leaseMs };
    const completed = await LeaseHeartbeat.during(run, beat, () =>
      stepRunner.run(run, {
        node,
        visit,
        incoming: blueprint.edges.filter((e) => e.target === node.id).length,
        from: entry.from,
        secrets: this._secrets,
        timeoutMs: this._settings.stepTimeoutMs,
      }),
    );
    if (completed === undefined) {
      return undefined;
    }
    const { result: outcome, held } = completed;
    // The step's write is based on the run as the last beat of its lease wrote it; a step written
    // ends the count of take-overs.
    const next: FlowRun = {
      ...runInbox.with(runWrites.unleased(run), held.inbox ?? []),
      queue: rest,
      visits: { ...run.visits, [node.id]: visit },
      steps: run.steps + 1,
      ...this._lease(),
      revision: held.revision,
    };
    return this._apply({ run: next, base: held, blueprint, entry }, outcome);
  }

  /**
   * Writes what a step gave; a call (`FlowCall`) is refused or started after the write, and the run
   * is read again, since a callee that ended at once has already handed its end to the inbox.
   */
  private async _apply(target: StepTarget, outcome: StepOutcome): Promise<FlowRun> {
    const call = 'error' in outcome ? undefined : outcome.call;
    if (call === undefined) {
      return this._write(target, outcome);
    }
    const { run, entry } = target;
    const refusal = await flowCalls.refuse(run, call);
    if (refusal !== undefined) {
      const { isDeveloper, ...error } = refusal;
      return this._write(target, { error: { ...error, node: entry.node }, isDeveloper });
    }
    const saved = await this._write(target, outcome);
    await flowCalls.start(saved, entry.node, call);
    return (await this._runs.find(saved.id)) ?? saved;
  }

  private _write(target: StepTarget, outcome: StepOutcome): Promise<FlowRun> {
    const { base } = target;
    return runWrites.write(
      {
        save: (run) => runInbox.save(this._runs, run, base),
        delayer: this._delayer,
        fail: (run, error) => this._fail(run, error, base),
      },
      target,
      outcome,
    );
  }

  /** No step left: `waiting` while a node waits, else `completed`; the lease is let go. */
  private async _settle(run: FlowRun): Promise<FlowRun> {
    const rest = runWrites.unleased(run);
    let done: FlowRun;
    try {
      if (run.waits.length > 0) {
        return await this._runs.update({ ...rest, status: 'waiting' });
      }
      done = await this._runs.update({
        ...rest,
        status: 'completed',
        finishedAt: new Date().toISOString(),
      });
    } catch (e) {
      // An entry came meanwhile: the run, still `running`, takes it in the next turn of the drive.
      return runInbox.rebased(this._runs, e, run);
    }
    flowMetrics.finished(run.flow, 'completed');
    await flowCalls.ended(done);
    return done;
  }

  /** Fails the run; with the `base` its driver read, an entry added meanwhile does not stop it. */
  private async _fail(run: FlowRun, error: RunError, base?: FlowRun): Promise<FlowRun> {
    const next: FlowRun = {
      ...runInbox.with(runWrites.unleased(run), []),
      // A failed run is over: its waits end with it, so no signal or time brings it back.
      waits: [],
      queue: [],
      status: 'failed',
      error,
      finishedAt: new Date().toISOString(),
    };
    const failed = await (base === undefined
      ? this._runs.update(next)
      : runInbox.save(this._runs, next, base));
    flowMetrics.finished(run.flow, 'failed');
    log.error('a flow run failed', {
      run: run.id,
      flow: run.flow,
      error: error.name,
      node: error.node,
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
   * after which the recovery hands it to the queue again (a job that was lost): `handOffMs`, far
   * longer than `leaseMs`, so a job late in a backlog is not taken as lost.
   */
  private _handOff(): { owner?: string; leaseUntil: string } {
    return this._queue === undefined
      ? this._lease()
      : { leaseUntil: new Date(Date.now() + this._settings.handOffMs).toISOString() };
  }

  /** This process holds the run for `leaseMs` more. */
  private _lease(): { owner: string; leaseUntil: string } {
    return {
      owner: this._owner,
      leaseUntil: new Date(Date.now() + this._settings.leaseMs).toISOString(),
    };
  }
}

const flowEngineImpl = new FlowEngineImpl();
/** Runs flows: `flowEngine.start(blueprint, { input })`. */
export const flowEngine: FlowEngine = flowEngineImpl;
flowTriggers.bind(flowEngineImpl);

// The recovery host of @leyyo/flow takes over the engine's runs whose process died.
flowRecoveries.register('leyyo.flow.engine', (now, signal) => flowEngine.recover(now, signal));
