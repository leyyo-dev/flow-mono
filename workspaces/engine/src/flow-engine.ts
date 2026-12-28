import { randomUUID } from 'node:crypto';
import { DeveloperError, logger, timeLimits } from '@leyyo/core';
import { flowRecoveries, timerDelayer, type FlowDelayer, type FlowQueue } from '@leyyo/flow';
import type { BlueprintJson, NodeJson } from '@leyyo/flow-types';
import { blueprintCheck } from './blueprint-check.ts';
import { blueprintGraph } from './blueprint-graph.ts';
import { earlySignals } from './early-signals.ts';
import { engineHost, type StartRequest } from './engine-host.ts';
import { EngineSettings } from './engine-settings.ts';
import { flowCalls } from './flow-calls.ts';
import { flowMetrics } from './flow-metrics.ts';
import { flowSimulator } from './flow-simulator.ts';
import { flowTasks } from './flow-tasks.ts';
import { flowTriggers } from './flow-triggers.ts';
import { RunChangedError } from './errors/run-changed.error.ts';
import { StepOutputError } from './errors/step-output.error.ts';
import { stepSaves } from './step-saves.ts';
import { LeaseHeartbeat } from './lease-heartbeat.ts';
import { mergeRounds } from './merge-rounds.ts';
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
  RunError,
  RunStore,
  StartOptions,
} from './run-types.ts';
import { ownWaits } from './run-waits.ts';
import { runWrites } from './run-writes.ts';
import type { SimulateOptions, Simulation, SimulationScenario } from './simulation-types.ts';
import { waitEnds } from './wait-ends.ts';
import './table-nodes.ts';
import { runIsolation } from './run-isolation.ts';
import { runStoreOpening } from './run-store-opening.ts';
import { stepRunner, type StepOutcome } from './step-runner.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('FlowEngine'));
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
  /** The runs this process drives now, each with the end of its drive. */
  private readonly _driving = new Map<string, Promise<undefined>>();
  /** Whether the application stops: no step begins, a run is let go instead. */
  private _isDraining = false;
  private readonly _settings = new EngineSettings();

  constructor() {
    engineHost.bind({
      runs: () => this._runs,
      blueprints: () => this._blueprints,
      maxCallDepth: () => this._settings.maxCallDepth,
      maxCalledRuns: () => this._settings.maxCalledRuns,
      startRun: (blueprint, request) => this._startRun(blueprint, request),
      deliver: (runId, entry) => this._deliver(runId, { id: randomUUID(), ...entry }),
      resume: () => {
        this._isDraining = false;
      },
      drain: (timeoutMs) => this._drain(timeoutMs),
    });
  }

  /** The run store `main` (`flowRunStores`); a memory one is made when none is attached. */
  private get _runs(): RunStore {
    return flowRunStores.get();
  }

  /**
   * The opening of a run store `main` attached after the host's hook, while it runs (record-39);
   * `undefined` otherwise, so a call on an open store reads one field and waits for nothing. The
   * calls that reach the run store first wait for it: the collections of a records store are made
   * before its first run is written. A failed opening fails the calls that waited with its error,
   * so nothing meets a store that is not open; the next call opens it again.
   */
  private get _opening(): Promise<void> | undefined {
    return runStoreOpening.gate;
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
    const isolation = runIsolation.capture();
    return this._startRun(blueprint, { options, id: options.id ?? randomUUID(), isolation });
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
  private async _startRun(blueprint: BlueprintJson, request: StartRequest): Promise<FlowRun> {
    const { options, id, caller, isolation } = request;
    const starts = blueprintCheck.check(blueprint);
    const opening = this._opening;
    if (opening !== undefined) {
      await opening;
    }
    const known = options.id === undefined ? undefined : await this._runs.find(id);
    if (known !== undefined) {
      return this._startedOf(known, blueprint);
    }
    const pinned = await blueprintCheck.keep(this._blueprints, blueprint);
    const lease = this._handOff();
    const made = { blueprint, options, id, caller, starts, lease, isolation, pinned };
    const run = runWrites.create(made);
    try {
      await this._runs.insert(run);
    } catch (e) {
      const other = e instanceof RunChangedError ? await this._runs.find(id) : undefined;
      if (options.id === undefined || other === undefined) {
        throw e;
      }
      // Another start of the id came first.
      return this._startedOf(other, blueprint);
    }
    return this._continue(run, blueprint);
  }

  /**
   * The run a start with its id finds: the answer when it is one of the flow, of any version, in
   * the isolation of the call.
   * @throws {DeveloperError} `leyyo.flow.engine.id-taken`.
   */
  private _startedOf(run: FlowRun, blueprint: BlueprintJson): FlowRun {
    const isOwn = runIsolation.isOwn(run);
    if (isOwn && run.flow.startsWith(`${blueprint.fqn}@`)) {
      return run;
    }
    throw new DeveloperError(
      'leyyo.flow.engine.id-taken',
      `The id ${run.id} is a run of another ${isOwn ? 'flow' : 'tenant'}`,
      {
        id: run.id,
        flow: blueprint.fqn,
        hint: 'The runs of every flow and every tenant share one store, so an id names one run.',
        fix: 'Give the run an id of its own, with the flow and the tenant in it (`charge-${tenantId}-${orderId}`), or leave the id out.',
      },
    );
  }

  async wake(id: string, now = new Date()): Promise<FlowRun | undefined> {
    // A run of another tenant is answered as missing, never woken from its call.
    return (await this.find(id)) && this._deliver(id, { id: randomUUID(), at: now.toISOString() });
  }

  async signal(name: string, key: string, data: unknown = null): Promise<number> {
    const signal = { name, key };
    const output = runWrites.json(data);
    const opening = this._opening;
    if (opening !== undefined) {
      await opening;
    }
    const waiting = await this._waitingFor(signal);
    if (waiting.length > 0 || this._settings.signalKeepMs <= 0) {
      return this._signalAll(waiting, signal, output);
    }
    // Its run may still run the step before the wait: the signal is kept, and a second look finds a
    // run that wrote its wait meanwhile. Dropping it takes it, unless the run was faster.
    const id = await earlySignals.keep(this._runs, signal, output);
    const late = await this._waitingFor(signal);
    return late.length > 0 && (await this._runs.dropSignal(id))
      ? this._signalAll(late, signal, output)
      : 0;
  }

  /** The runs waiting for the signal that the call may move. */
  private async _waitingFor(signal: NonNullable<InboxEntry['signal']>): Promise<FlowRun[]> {
    const waiting = await this._runs.findWaiting(signal);
    return waiting.filter((r) => runIsolation.isOwn(r));
  }

  /** Hands the signal to every run; one that fails keeps no other from it, its error comes last. */
  private async _signalAll(
    waiting: readonly FlowRun[],
    signal: NonNullable<InboxEntry['signal']>,
    output: unknown,
  ): Promise<number> {
    const errors: unknown[] = [];
    for (const run of waiting) {
      try {
        await this._deliver(run.id, { id: randomUUID(), signal, output });
      } catch (e) {
        log.warn('a run did not go on with its signal', e, { run: run.id, signal: signal.name });
        errors.push(e);
      }
    }
    if (errors.length > 0) {
      throw errors[0];
    }
    return waiting.length;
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
      if (this._isDraining) {
        break;
      }
      signal?.throwIfAborted();
      if (this._driving.has(stale.id)) {
        continue;
      }
      try {
        count += (await this._takeOver(stale)) ? 1 : 0;
      } catch (e) {
        // One run that cannot go on keeps no other from it; its lease runs out again.
        log.warn('a run taken over stopped with an error', e, { run: stale.id });
      }
    }
    count += await this._recoverWaits(runs, now, signal);
    await earlySignals.expire(runs, now, this._settings.signalKeepMs);
    return count;
  }

  /** Goes on with the waiting runs whose time or answer never came; answers how many. */
  private async _recoverWaits(runs: RunStore, now: Date, signal?: AbortSignal): Promise<number> {
    let count = 0;
    for (const run of this._isDraining ? [] : await runs.findDue(now.toISOString())) {
      if (this._isDraining) {
        break;
      }
      signal?.throwIfAborted();
      try {
        count += (await this._wakeDue(run, now)) ? 1 : 0;
      } catch (e) {
        log.warn('a waiting run could not be woken; the next round tries again', e, {
          run: run.id,
        });
      }
    }
    return count;
  }

  /** Ends the waits of a run that are over; one that is not is looked at later again. */
  private async _wakeDue(run: FlowRun, now: Date): Promise<boolean> {
    const at = now.toISOString();
    const missed = await ownWaits.missed(run.waits);
    for (const entry of missed) {
      await this._deliver(run.id, entry);
    }
    const isTime = run.waits.some((w) => w.until !== undefined && w.until <= at);
    if (isTime) {
      await this._deliver(run.id, { id: randomUUID(), at });
    }
    if (missed.length > 0 || isTime) {
      log.info('a waiting run goes on by the recovery', { run: run.id });
      return true;
    }
    try {
      await this._runs.update(await ownWaits.checked(run, now));
    } catch (e) {
      // Something came for the run meanwhile.
      if (!(e instanceof RunChangedError)) {
        throw e;
      }
    }
    return false;
  }

  /** Takes a stale run over and goes on with it; `false` when it failed or another pod took it. */
  private async _takeOver(stale: FlowRun): Promise<boolean> {
    const blueprint = await this._blueprintOf(stale);
    if (blueprint === undefined) {
      log.error('a run cannot be taken over: its blueprint is not kept', { run: stale.id });
      return false;
    }
    // A run handed to the queue (no owner) lost its job; no driver died on it.
    const takeOvers = (stale.takeOvers ?? 0) + (stale.owner === undefined ? 0 : 1);
    const maxTakeOvers = this._settings.maxTakeOvers;
    try {
      if (takeOvers > maxTakeOvers) {
        await this._fail(stale, runProblems.takeOverOf(stale, maxTakeOvers));
        return false;
      }
      const taken = await this._runs.update({
        ...runWrites.unleased(stale),
        ...this._handOff(),
        ...(takeOvers === 0 ? {} : { takeOvers }),
      });
      log.info('a run is taken over from a process that stopped', { run: taken.id, takeOvers });
      await this._continue(taken, blueprint);
      return true;
    } catch (e) {
      if (e instanceof RunChangedError) {
        return false;
      }
      throw e;
    }
  }

  /** The blueprint a run goes on with: the copy it is pinned to, else its version. */
  private _blueprintOf(run: FlowRun): Promise<BlueprintJson | undefined> {
    return this._blueprints.find(run.blueprint ?? run.flow);
  }

  async drive(runId: string): Promise<FlowRun | undefined> {
    const opening = this._opening;
    if (opening !== undefined) {
      await opening;
    }
    for (let attempt = 1; ; attempt++) {
      // A run of another tenant is answered as missing, never driven from its call.
      const run = runIsolation.own(await this._runs.find(runId));
      if (run?.status !== 'running' || this._isHeld(run)) {
        return run;
      }
      const blueprint = await this._blueprintOf(run);
      if (blueprint === undefined) {
        return run;
      }
      try {
        return await this._driveQueued(run, blueprint);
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

  /** Whether another process holds the run, or this one drives it already for another job. */
  private _isHeld(run: FlowRun): boolean {
    const isHeldElsewhere =
      run.owner !== undefined &&
      run.owner !== this._owner &&
      (run.leaseUntil ?? '') > new Date().toISOString();
    return isHeldElsewhere || this._driving.has(run.id);
  }

  /** Drives the run of a job; while the application stops it is left to the other pods. */
  private async _driveQueued(run: FlowRun, blueprint: BlueprintJson): Promise<FlowRun> {
    if (this._isDraining) {
      // Its job is used up here: the recovery of another pod hands the run again. An owner that
      // died stays written, so that take-over is counted.
      return run.owner === undefined ? this._release(run) : run;
    }
    return this._drive(await this._runs.update({ ...run, ...this._lease() }), blueprint);
  }

  async activate(blueprint: BlueprintJson): Promise<void> {
    await blueprintCheck.keep(this._blueprints, blueprint);
    await flowTriggers.activate(blueprint);
  }

  deactivate(ref: string): Promise<void> {
    return flowTriggers.deactivate(ref);
  }

  isActive(ref: string): boolean {
    return flowTriggers.isActive(ref);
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
    this._isDraining = false;
  }

  /** Lets no step begin any more and waits for the drives to end: at most `timeoutMs` when given. */
  private async _drain(timeoutMs?: number): Promise<void> {
    this._isDraining = true;
    const idle = this._idle();
    if (timeoutMs === undefined) {
      await idle;
    } else if (await timeLimits.outlasts(idle, timeoutMs)) {
      log.warn('steps of flow runs did not end within the drain budget; their runs stay leased', {
        runs: [...this._driving.keys()],
        timeoutMs,
      });
    }
  }

  private async _idle(): Promise<void> {
    // A drive that ends may wake another run (a caller), which is let go in a drive of its own.
    while (this._driving.size > 0) {
      await Promise.all(this._driving.values());
    }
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
        const blueprint = await this._blueprintOf(run);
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
    // A time never beats an answer that did not reach the run: the task is closed first, so no
    // answer comes any more, then the one of a task that was closed already is read.
    const inbox = run.inbox ?? [];
    const timed = inbox.flatMap((e) => (e.at === undefined ? [] : runInbox.matched(run, e)));
    await waitEnds.ended(timed, 'time');
    const missed = await ownWaits.missed(timed);
    const taken = runInbox.take(runInbox.with(run, [...missed, ...inbox]), blueprint);
    if (taken.failure !== undefined) {
      return this._fail(taken.run, taken.failure, base);
    }
    if (base !== undefined) {
      return runInbox.save(this._runs, { ...taken.run, ...this._lease() }, base);
    }
    const woken = await this._runs.update({ ...taken.run, status: 'running', ...this._handOff() });
    return this._continue(woken, blueprint);
  }

  /**
   * Runs steps until the run ends, another driver takes it over, a renewal is unconfirmed or the
   * application stops.
   */
  private async _drive(start: FlowRun, blueprint: BlueprintJson): Promise<FlowRun> {
    const nodes = new Map(blueprint.nodes.map((n) => [n.id, n]));
    let run = start;
    const ended = Promise.withResolvers<undefined>();
    this._driving.set(start.id, ended.promise);
    try {
      while (run.status === 'running') {
        const isCalling = (run.calls ?? []).length > 0;
        if (this._isDraining && (isCalling || run.queue.length > 0)) {
          return await this._letGo(run);
        }
        const next = await (isCalling ? this._call(run) : this._step(run, blueprint, nodes));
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
      // A signal may drive the run on already, in a drive of its own.
      if (this._driving.get(start.id) === ended.promise) {
        this._driving.delete(start.id);
      }
      ended.resolve(undefined);
    }
  }

  /** Lets a run go between two steps; with a queue its job goes to the pods that go on. */
  private async _letGo(run: FlowRun): Promise<FlowRun> {
    const released = await this._release(run);
    log.info('a run is let go: the application stops', { run: run.id });
    try {
      await this._queue?.push(run.id);
    } catch (e) {
      // The queue may be closed already; the recovery hands the run again.
      log.warn('a run let go was not handed to the queue', e, { run: run.id });
    }
    return released;
  }

  private _release(run: FlowRun): Promise<FlowRun> {
    return runInbox.save(this._runs, runWrites.released(run), run);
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
      if ((run.inbox ?? []).length > 0) {
        return this._take(run, blueprint, run);
      }
      return (await this._takeEarly(run)) ?? this._settle(run, blueprint);
    }
    const node = nodes.get(entry.node);
    if (node === undefined || run.steps >= this._settings.maxSteps) {
      return this._fail(run, runProblems.stepOf(run, entry, this._settings.maxSteps), run);
    }
    const visit = (run.visits[node.id] ?? 0) + 1;
    const completed = await LeaseHeartbeat.during(run, this._beat, (lost) =>
      stepRunner.run(run, {
        node,
        visit,
        entering: blueprintGraph.entering(blueprint, node.id, { queue: rest, waits: run.waits }),
        entry,
        secrets: this._secrets,
        timeoutMs: this._settings.stepTimeoutMs,
        lost,
      }),
    );
    if (completed === undefined) {
      return undefined;
    }
    const { result: outcome, held } = completed;
    // The step's write is based on the run as the last beat of its lease wrote it; a step written
    // ends the count of take-overs.
    const next: FlowRun = {
      ...runWrites.unleased(run),
      queue: rest,
      visits: { ...run.visits, [node.id]: visit },
      steps: run.steps + 1,
      ...this._lease(),
    };
    const target = { run: runInbox.onto(next, run, held), base: held, blueprint, entry };
    return this._apply(target, outcome);
  }

  /**
   * The run with the signals that came before its waits in its inbox, for the next turn of its
   * drive; `undefined` without one. Looked for before the run waits, so a run taken over from a
   * process that died after the wait was written finds them too.
   */
  private async _takeEarly(run: FlowRun): Promise<FlowRun | undefined> {
    const entries = await earlySignals.entriesOf(this._runs, run);
    if (entries.length === 0) {
      return undefined;
    }
    const taken = await runInbox.save(this._runs, runInbox.with(run, entries), run);
    // A kept signal goes only once the run has it.
    for (const { id } of entries) {
      await this._runs.dropSignal(id);
    }
    return taken;
  }

  /** What the renewal of a lease needs. */
  private get _beat(): Parameters<typeof LeaseHeartbeat.during>[1] {
    return { runs: this._runs, lease: () => this._lease(), leaseMs: this._settings.leaseMs };
  }

  /** Writes what a step gave; a call (`FlowCall`) the engine refuses is the step's error. */
  private async _apply(target: StepTarget, outcome: StepOutcome): Promise<FlowRun> {
    const call = 'error' in outcome ? undefined : outcome.call;
    const refusal = call === undefined ? undefined : await flowCalls.refuse(target.run, call);
    if (refusal === undefined) {
      return this._write(target, outcome);
    }
    const { isDeveloper, ...error } = refusal;
    return this._write(target, { error: { ...error, node: target.entry.node }, isDeveloper });
  }

  /**
   * Starts the next call a step wrote and takes it off the run, also after a take-over: the callee
   * has the id of the step, so it starts once. Without a queue it runs here, however long, and the
   * caller keeps its lease meanwhile; an end it hands to the inbox at once is kept.
   */
  private async _call(run: FlowRun): Promise<FlowRun | undefined> {
    const [call, ...rest] = run.calls ?? [];
    if (call === undefined) {
      return run;
    }
    const started = await LeaseHeartbeat.during(run, this._beat, () => flowCalls.start(run, call));
    if (started === undefined) {
      return undefined;
    }
    const { held } = started;
    const next = { ...runWrites.withCalls(runWrites.unleased(run), rest), ...this._lease() };
    return runInbox.save(this._runs, runInbox.onto(next, run, held), held);
  }

  /** Writes what a step gave; an output that cannot be kept leaves by `error`, or fails the run. */
  private async _write(target: StepTarget, outcome: StepOutcome): Promise<FlowRun> {
    const { base, entry } = target;
    const parts = {
      save: (run: FlowRun) => stepSaves.save(this._runs, run, base, entry.node),
      schedule: (run: FlowRun, at: string) => stepSaves.schedule(this._delayer, run, at),
      fail: (run: FlowRun, error: RunError) => this._fail(run, error, base),
    };
    try {
      return await runWrites.write(parts, target, outcome);
    } catch (e) {
      if (!(e instanceof StepOutputError) || 'error' in outcome) {
        throw e;
      }
      log.error('the output of a step cannot be kept', e, { run: base.id, node: entry.node });
      const error = runProblems.of(e, entry.node);
      return runWrites.write(parts, target, { error, isDeveloper: false });
    }
  }

  /**
   * No step left: `waiting` while a node waits, `failed` when a merge still holds arrivals (no
   * branch can come any more), else `completed`; the lease is let go.
   */
  private async _settle(run: FlowRun, blueprint: BlueprintJson): Promise<FlowRun> {
    const problem = run.waits.length > 0 ? undefined : mergeRounds.problemOf(run, blueprint);
    if (problem !== undefined) {
      return this._fail(run, problem, run);
    }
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
      ...runInbox.with(runWrites.withCalls(runWrites.unleased(run), []), []),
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

  /**
   * Drives the run here, or hands it to the queue, whose worker drives it on any pod. The run is
   * kept already, so a push the queue refuses is no error of the caller, who would start it a second
   * time: the next recovery round hands it again.
   */
  private async _continue(run: FlowRun, blueprint: BlueprintJson): Promise<FlowRun> {
    if (this._queue === undefined) {
      return this._drive(run, blueprint);
    }
    try {
      await this._queue.push(run.id);
      return run;
    } catch (e) {
      log.error('a run was not handed to the queue; the recovery hands it again', e, {
        run: run.id,
      });
    }
    try {
      return await this._release(run);
    } catch (e) {
      // A job that went out after all, or a store that is down: the run is handed after `handOffMs`.
      log.warn('a run not handed to the queue keeps its hand-off time', e, { run: run.id });
      return run;
    }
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
