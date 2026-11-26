import { DeveloperError, getFqn, logger } from '@leyyo/core';
import type { BlueprintJson } from '@leyyo/flow-types';
import { FlowCallDepthError } from './errors/flow-call-depth.error.ts';
import { RunCancelledError } from './errors/run-cancelled.error.ts';
import { RunChangedError } from './errors/run-changed.error.ts';
import { flowConnectors } from './flow-connectors.ts';
import { flowMetrics } from './flow-metrics.ts';
import { FQN } from './namespace.ts';
import { runWrites } from './run-writes.ts';
import { waitEnds } from './wait-ends.ts';
import { engineHost } from './engine-host.ts';
import type { FlowRun, RunError } from './run-types.ts';
import type { ConnectorContext, ConnectorResult, StepCall } from './types.ts';

const log = logger.named('leyyo.flow.engine.FlowCalls');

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
    waitEnds.on(SIGNAL, async (wait, end) => {
      if (end === 'over' && wait.signal !== undefined) {
        await this.cancel(wait.signal.key);
      }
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

  /** Why the call may not start: too deep, or a callee that is not kept. */
  async refuse(run: FlowRun, call: StepCall): Promise<Refusal | undefined> {
    const host = engineHost.get();
    const maxCallDepth = host.maxCallDepth();
    if ((run.caller?.depth ?? 0) >= maxCallDepth) {
      const error = new FlowCallDepthError({ id: run.id, maxCallDepth });
      return { name: this._nameOf(FlowCallDepthError), message: error.message, isDeveloper: false };
    }
    if ((await this.resolve(call.flow)) === undefined) {
      return {
        name: this._nameOf(DeveloperError),
        message: `The flow ${call.flow} is not kept; publish it before a flow calls it`,
        isDeveloper: true,
      };
    }
    return undefined;
  }

  /** Starts the callee once; a step tried again finds the run it started. */
  async start(caller: FlowRun, node: string, call: StepCall): Promise<void> {
    const host = engineHost.get();
    // The version is pinned here: "the latest published" is read once, when the callee starts.
    const blueprint = await this.resolve(call.flow);
    if (blueprint === undefined || (await host.runs().find(call.id)) !== undefined) {
      return;
    }
    await host.startRun(
      blueprint,
      { input: call.input, ctx: caller.ctx, settings: caller.settings },
      call.id,
      {
        run: caller.id,
        node,
        depth: (caller.caller?.depth ?? 0) + 1,
        isWaiting: call.mode === 'wait',
      },
    );
  }

  /**
   * Hands the end of a called run to its waiting caller: its outputs by `default`, its failure or
   * cancellation by `error`, or the caller fails when its node has no `error` edge.
   */
  async ended(run: FlowRun): Promise<void> {
    const host = engineHost.get();
    if (run.caller?.isWaiting !== true) {
      return;
    }
    const caller = await host.runs().find(run.caller.run);
    const wait = caller?.waits.find((w) => w.signal?.name === SIGNAL && w.signal.key === run.id);
    if (caller === undefined || wait === undefined) {
      return;
    }
    if (run.status === 'completed') {
      await host.resume(caller, wait, run.outputs, 'default');
      return;
    }
    const error: RunError =
      run.status === 'failed' && run.error !== undefined
        ? { ...run.error, node: wait.node }
        : {
            name: this._nameOf(RunCancelledError),
            message: new RunCancelledError({ id: run.id }).message,
            node: wait.node,
          };
    const blueprint = await host.blueprints().find(caller.flow);
    const hasErrorEdge =
      blueprint?.edges.some((e) => e.source === wait.node && e.sourcePort === 'error') ?? false;
    await (hasErrorEdge ? host.resume(caller, wait, { error }, 'error') : host.fail(caller, error));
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
        ...runWrites.unleased(run),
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
