import { DeveloperError, getFqn, logger } from '@leyyo/core';
import type { BlueprintJson } from '@leyyo/flow-types';
import { FlowCallDepthError } from './errors/flow-call-depth.error.ts';
import { FlowCallLimitError } from './errors/flow-call-limit.error.ts';
import { FlowRunCancelledError } from './errors/flow-run-cancelled.error.ts';
import { RunChangedError } from './errors/run-changed.error.ts';
import { flowConnectors } from './flow-connectors.ts';
import { flowMetrics } from './flow-metrics.ts';
import { FQN } from './leyyo/namespace.ts';
import { runInbox } from './run-inbox.ts';
import { runWrites } from './run-writes.ts';
import { waitEnds } from './wait-ends.ts';
import { engineHost } from './engine-host.ts';
import type { FlowRun, InboxEntry, PendingCall, RunError, WaitEntry } from './run-types.ts';
import type { ConnectorContext, ConnectorResult, StepCall } from './types.ts';

const log = logger.named(FQN.of('FlowCalls'));

/** The signal a waiting `FlowCall` waits for; its key is the callee's run id. */
const SIGNAL = 'leyyo.flow.call';
const REF = 'leyyo.flow.engine.FlowCall@1';

/** The input of a FlowCall: the callee, how to call it, and its input. */
interface FlowCallInput {
  readonly flow: string;
  readonly mode?: 'wait' | 'start';
  readonly input?: unknown;
}

/** Why a call is refused: its error, and whether it is a mistake of the setup. */
interface Refusal {
  readonly name: string;
  readonly message: string;
  readonly isDeveloper: boolean;
}

/**
 * Flows that call flows: the built-in `FlowCall` node, the callee started as a run of its own
 * naming its caller, its end handed back to a waiting caller, and the chains checked for cycles.
 */
class FlowCalls {
  /** Attaches the `FlowCall` node; a run that is over cancels the runs it waits for. */
  attach(): void {
    waitEnds.on(SIGNAL, {
      ended: async (wait, end) => {
        if (end === 'over' && wait.signal !== undefined) {
          await this.cancel(wait.signal.key);
        }
      },
      missed: (wait) => this._missed(wait),
    });
    flowConnectors.attach({
      fqn: FQN.of('FlowCall'),
      version: 1,
      kind: 'logic',
      sideEffects: true,
      check: (inputs) => this._checkInputs(inputs),
      look: { icon: 'flow', label: { en: 'Call a flow' } },
      input: { type: 'object', required: ['flow'] },
      execute: (ctx: ConnectorContext<FlowCallInput>) => this._run(ctx),
    });
  }

  /** Why the call may not start: too deep, too many, or a callee that is not kept. */
  async refuse(run: FlowRun, call: StepCall): Promise<Refusal | undefined> {
    const host = engineHost.get();
    const maxCallDepth = host.maxCallDepth();
    if ((run.caller?.depth ?? 0) >= maxCallDepth) {
      const error = new FlowCallDepthError({ id: run.id, maxCallDepth });
      return { name: this._nameOf(FlowCallDepthError), message: error.message, isDeveloper: false };
    }
    if ((await this.resolve(call.flow)) === undefined) {
      return { ...this._notKept(call.flow), isDeveloper: true };
    }
    const root = this._rootOf(run);
    const maxCalledRuns = host.maxCalledRuns();
    if (!(await this._count(root, maxCalledRuns))) {
      const error = new FlowCallLimitError({ id: root, maxCalledRuns });
      return { name: this._nameOf(FlowCallLimitError), message: error.message, isDeveloper: false };
    }
    return undefined;
  }

  /** The first run of a chain of calls; of an earlier version's run its caller, the nearest known. */
  private _rootOf(run: FlowRun): string {
    return run.caller?.root ?? run.caller?.run ?? run.id;
  }

  /**
   * Counts one more call below the root, on the root itself, which also counts when it ended;
   * `false` when they reached `max`. A driver of the root takes the count over (`runInbox.save`).
   */
  private async _count(root: string, max: number): Promise<boolean> {
    const runs = engineHost.get().runs();
    for (;;) {
      const run = await runs.find(root);
      if (run === undefined) {
        return true;
      }
      const called = (run.called ?? 0) + 1;
      if (called > max) {
        return false;
      }
      try {
        await runs.update({ ...run, called });
        return true;
      } catch (e) {
        if (!(e instanceof RunChangedError)) {
          throw e;
        }
      }
    }
  }

  /**
   * Starts the callee once; a call taken up again finds the run it started. A callee that is not
   * kept any more ends the wait of its caller with an error.
   */
  async start(caller: FlowRun, call: PendingCall): Promise<void> {
    const host = engineHost.get();
    if ((await host.runs().find(call.id)) !== undefined) {
      return;
    }
    // The version is pinned here: "the latest published" is read once, when the callee starts.
    const blueprint = await this.resolve(call.flow);
    if (blueprint === undefined) {
      await this._unkept(caller, call);
      return;
    }
    try {
      await this._startRun(blueprint, caller, call);
    } catch (e) {
      if ((await host.runs().find(call.id)) === undefined) {
        throw e;
      }
      // Started, here or by another pod: the callee goes on by its own lease.
      log.warn('a called run stopped with an error', e, { run: call.id, caller: caller.id });
    }
  }

  private async _startRun(
    blueprint: BlueprintJson,
    caller: FlowRun,
    call: PendingCall,
  ): Promise<void> {
    await engineHost.get().startRun(blueprint, {
      options: { input: call.input, ctx: caller.ctx, settings: caller.settings },
      id: call.id,
      caller: {
        run: caller.id,
        node: call.node,
        root: this._rootOf(caller),
        depth: (caller.caller?.depth ?? 0) + 1,
        isWaiting: call.mode === 'wait',
      },
      // The tenant of its caller, whatever call goes on with the caller now.
      isolation: caller.isolation,
    });
  }

  /** Tells the caller, or the log when nobody waits, that the callee is not kept any more. */
  private async _unkept(caller: FlowRun, call: PendingCall): Promise<void> {
    const error: RunError = { ...this._notKept(call.flow), node: call.node };
    log.error('a called flow is not kept any more', { run: caller.id, flow: call.flow });
    if (call.mode === 'wait') {
      await engineHost.get().deliver(caller.id, { signal: { name: SIGNAL, key: call.id }, error });
    }
  }

  private _notKept(flow: string): { readonly name: string; readonly message: string } {
    return {
      name: this._nameOf(DeveloperError),
      message: `The flow ${flow} is not kept; publish it before a flow calls it`,
    };
  }

  /** The end of a called run that never reached its caller. */
  private async _missed(wait: WaitEntry): Promise<Omit<InboxEntry, 'id'> | undefined> {
    const id = wait.signal?.key ?? '';
    const callee = await engineHost.get().runs().find(id);
    if (callee === undefined) {
      log.error('a run waits for a called run that is not kept', { run: id, node: wait.node });
      return undefined;
    }
    const isOver = callee.status !== 'running' && callee.status !== 'waiting';
    return isOver ? this._endOf(callee, wait.node) : undefined;
  }

  /**
   * Hands the end of a called run to its waiting caller: its outputs by `default`, its failure or
   * cancellation by `error`, or the caller fails when its node has no `error` edge.
   */
  async ended(run: FlowRun): Promise<void> {
    if (run.caller?.isWaiting !== true) {
      return;
    }
    await engineHost.get().deliver(run.caller.run, this._endOf(run, run.caller.node));
  }

  /** The end of a called run as the wait of the caller's node takes it. */
  private _endOf(run: FlowRun, node: string): Omit<InboxEntry, 'id'> {
    const signal = { name: SIGNAL, key: run.id };
    if (run.status === 'completed') {
      return { signal, output: run.outputs, port: 'default' };
    }
    const error: RunError =
      run.status === 'failed' && run.error !== undefined
        ? { ...run.error, node }
        : {
            name: this._nameOf(FlowRunCancelledError),
            message: new FlowRunCancelledError({ id: run.id }).message,
            node,
          };
    return { signal, error };
  }

  /** Cancels a run that has not ended, then the runs it waits for, then tells its caller. */
  async cancel(runId: string): Promise<FlowRun | undefined> {
    const runs = engineHost.get().runs();
    const run = await runs.find(runId);
    if (run === undefined || (run.status !== 'running' && run.status !== 'waiting')) {
      return run;
    }
    let cancelled: FlowRun;
    try {
      cancelled = await runs.update({
        ...runInbox.with(runWrites.withCalls(runWrites.unleased(run), []), []),
        waits: [],
        queue: [],
        status: 'cancelled',
        finishedAt: new Date().toISOString(),
      });
    } catch (e) {
      if (e instanceof RunChangedError) {
        // A step was written meanwhile: cancel what the run is now.
        return this.cancel(runId);
      }
      throw e;
    }
    flowMetrics.finished(run.flow, 'cancelled');
    log.info('a flow run was cancelled', { run: run.id, flow: run.flow });
    // The run is over first, so the callees' ends find no wait of it to go on with.
    await waitEnds.ended(run.waits, 'over');
    await this.ended(cancelled);
    return cancelled;
  }

  /**
   * The blueprint a call names: its version (`fqn@3`), or the latest published one of an FQN
   * without a version (`BlueprintStore.findLatest`).
   */
  async resolve(flow: string): Promise<BlueprintJson | undefined> {
    const store = engineHost.get().blueprints();
    if (flow.includes('@')) {
      return store.find(flow);
    }
    return store.findLatest === undefined ? undefined : store.findLatest(flow);
  }

  /** Walks the chain of fixed callees: each kept, none coming back. */
  async check(blueprint: BlueprintJson): Promise<void> {
    await this._walk(blueprint, [`${blueprint.fqn}@${String(blueprint.version)}`]);
  }

  private async _walk(blueprint: BlueprintJson, chain: readonly string[]): Promise<void> {
    for (const node of blueprint.nodes) {
      const flow = node.inputs['flow'];
      if (node.connector !== REF || typeof flow !== 'string' || flow.includes('{{')) {
        continue;
      }
      // A flow called again in the chain, whatever its version, is a cycle.
      const fqn = flow.split('@')[0];
      if (chain.some((ref) => ref.split('@')[0] === fqn)) {
        const problem = `The flows call each other: ${[...chain, flow].join(' -> ')}`;
        throw new DeveloperError('leyyo.flow.engine.call-cycle', problem, { chain: [...chain] });
      }
      const callee = await this.resolve(flow);
      if (callee === undefined) {
        const problem = `The flow ${flow}, which ${chain.at(-1) ?? ''} calls, is not kept`;
        throw new DeveloperError('leyyo.flow.engine.unknown-flow', problem, { flow });
      }
      await this._walk(callee, [...chain, `${callee.fqn}@${String(callee.version)}`]);
    }
  }

  /** The step of a FlowCall: the call to make, and a wait for it in the `wait` mode. */
  private _run(ctx: ConnectorContext<FlowCallInput>): ConnectorResult<unknown> {
    const mode = ctx.input.mode ?? 'wait';
    const call: StepCall = {
      flow: ctx.input.flow,
      input: ctx.input.input ?? null,
      mode,
      id: ctx.stepKey,
    };
    return mode === 'start'
      ? { output: { runId: call.id }, call }
      : { wait: { signal: { name: SIGNAL, key: call.id } }, call };
  }

  private _checkInputs(inputs: Readonly<Record<string, unknown>>): string | undefined {
    const { flow, mode } = inputs;
    if (typeof flow !== 'string') {
      return 'has no flow';
    }
    if (!flow.includes('{{') && !/^[^@\s]+(@[1-9]\d*)?$/.test(flow)) {
      return `names the flow ${flow}, which is no fqn or fqn@version`;
    }
    if (mode !== undefined && mode !== 'wait' && mode !== 'start') {
      return 'has a mode other than wait and start';
    }
    return undefined;
  }

  private _nameOf(cls: abstract new (...args: never[]) => unknown): string {
    return getFqn(cls) ?? cls.name;
  }
}

/**
 * The calls of flows.
 * @internal
 */
export const flowCalls = new FlowCalls();
