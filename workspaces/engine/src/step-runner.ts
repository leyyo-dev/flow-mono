import { runIsolation } from './run-isolation.ts';
import { BaseError, DeveloperError, getFqn, logger, timeLimits } from '@leyyo/core';
import type { NodeJson } from '@leyyo/flow-types';
import { retryTool } from '@leyyo/util-retry';
import { StepTimeoutError } from './errors/step-timeout.error.ts';
import { flowConnectors } from './flow-connectors.ts';
import { references } from './references.ts';
import type { FlowRun, QueueEntry, RunError } from './run-types.ts';
import type { EnteringEdge, NodeContext, StepResult } from './types.ts';
import { FQN } from './leyyo/namespace.ts';

/** The longest timer of Node; a longer limit is none for one try. */
const MAX_TIMER_MS = 2_147_483_647;
/** How long a try past its limit is still waited for: as long as its limit, within these. */
const MIN_SETTLE_MS = 1_000;
const MAX_SETTLE_MS = 60_000;

const log = logger.named(FQN.of('StepRunner'));

/** What one step gave: its result, or the error it failed with. */
export type StepOutcome = StepResult | { readonly error: RunError; readonly isDeveloper: boolean };

/** A visit of a node, as the runner gives it to a step. */
interface Visit {
  readonly node: NodeJson;
  readonly visit: number;
  /** The edges that enter the node. */
  readonly entering: readonly EnteringEdge[];
  /** The queue's entry of the visit: the node and the edge that led here. */
  readonly entry: QueueEntry;
  readonly secrets: (key: string) => string | undefined;
  /** The time a step may take when its connector gives no `defaults.timeoutMs`; none when missing. */
  readonly timeoutMs?: number;
  /** Aborted when another driver took the run over: the running try stops, no other begins. */
  readonly lost?: AbortSignal;
}

/** Runs one step of a node: its references, its secrets, its tries; errors become an outcome. */
class StepRunner {
  async run(run: FlowRun, visit: Visit): Promise<StepOutcome> {
    const { node } = visit;
    const spec = flowConnectors.find(node.connector);
    if (spec?.kind === 'trigger') {
      return { port: 'default', output: run.input, isHeld: false };
    }
    const scope = { ...run.outputs, $input: run.input, $ctx: run.ctx, $settings: run.settings };
    const secrets = this._secretsOf(spec?.secrets ?? [], visit.secrets);
    const call = {
      input: this.inputOf(node, scope),
      secrets,
      stepKey: `${run.id}:${node.id}:${String(visit.visit)}`,
      node: this._nodeOf(run, visit),
    };
    const retry = spec?.defaults?.retry;
    const timeoutMs = spec?.defaults?.timeoutMs ?? visit.timeoutMs;
    // The step runs in the isolation (the tenant) its run keeps, never in the one of the process.
    // Each try gets a signal of its own, aborted at its time limit, so a connector's remote call
    // stops before the next try begins.
    const once = (): Promise<StepResult> => {
      const controller = new AbortController();
      return this._within(
        runIsolation.run(run, () =>
          flowConnectors.execute(node.connector, {
            ...call,
            signal:
              visit.lost === undefined
                ? controller.signal
                : AbortSignal.any([controller.signal, visit.lost]),
          }),
        ),
        call.stepKey,
        timeoutMs,
        controller,
      );
    };
    try {
      return await (retry === undefined
        ? once()
        : retryTool.run(once, {
            ...retry,
            isRetryable: (e) => this._isRetryable(e),
            // The tries that are left belong to the driver that took the run over.
            signal: visit.lost,
          }));
    } catch (e) {
      const isDeveloper = e instanceof DeveloperError;
      log.warn('a step of a flow failed', { run: run.id, node: node.id, isDeveloper });
      return {
        error: {
          name: this._nameOf(e),
          message: e instanceof Error ? e.message : String(e),
          node: node.id,
        },
        isDeveloper,
      };
    }
  }

  /** The inputs of a node with their references filled, but for its connector's literal inputs. */
  inputOf(node: NodeJson, scope: Readonly<Record<string, unknown>>): unknown {
    const literal = flowConnectors.find(node.connector)?.literalInputs ?? [];
    return Object.fromEntries(
      Object.entries(node.inputs).map(([key, value]) => [
        key,
        literal.includes(key) ? value : references.resolve(value, scope),
      ]),
    );
  }

  /** The node as its connector sees it: its ports, its state, its run. */
  private _nodeOf(run: FlowRun, visit: Visit): NodeContext {
    const { node, entering, entry } = visit;
    const ownPorts = node.ports ?? [];
    return {
      id: node.id,
      ports: ownPorts.map((p) => p.name),
      ownPorts,
      run: { id: run.id, flow: run.flow },
      state: run.states[node.id] ?? null,
      incoming: entering.length,
      entering,
      ...(entry.from === undefined ? {} : { from: entry.from }),
      ...(entry.edge === undefined ? {} : { edge: entry.edge }),
      ...(entry.rounds === undefined ? {} : { rounds: entry.rounds }),
    };
  }

  /** The secrets a connector names, read now; one the reader lacks is left out. */
  private _secretsOf(
    keys: readonly string[],
    read: (key: string) => string | undefined,
  ): Record<string, string> {
    const secrets: Record<string, string> = {};
    for (const key of keys) {
      const value = read(key);
      if (value !== undefined) {
        secrets[key] = value;
      }
    }
    return secrets;
  }

  /**
   * The work, or `StepTimeoutError` when it does not answer within `timeoutMs` (none: no limit). At
   * the limit the try's signal is aborted with the same error, and the try fails once its work
   * ended, so neither the next try nor what follows overtakes it; work that ignores the signal as
   * long again (1 to 60 s) is given up.
   */
  private async _within<T>(
    work: Promise<T>,
    step: string,
    timeoutMs: number | undefined,
    controller: AbortController,
  ): Promise<T> {
    if (
      timeoutMs === undefined ||
      timeoutMs > MAX_TIMER_MS ||
      !(await timeLimits.outlasts(work, timeoutMs))
    ) {
      return work;
    }
    const error = new StepTimeoutError({ step, timeoutMs });
    controller.abort(error);
    const settleMs = Math.min(MAX_SETTLE_MS, Math.max(MIN_SETTLE_MS, timeoutMs));
    if (await timeLimits.outlasts(work, settleMs)) {
      log.error('a try of a step is given up while it still runs; it may end after the next one', {
        step,
        waitedMs: timeoutMs + settleMs,
      });
    }
    throw error;
  }

  /** A runtime failure is worth another try; a developer error or a refusal (4xx) is not. */
  private _isRetryable(error: unknown): boolean {
    if (error instanceof DeveloperError) {
      return false;
    }
    if (error instanceof BaseError) {
      const status = error.params['$status'];
      if (typeof status === 'number' && status >= 400 && status < 500) {
        return status === 408 || status === 429;
      }
    }
    return true;
  }

  /** The FQN of an error's class, else its class name, else the type of the thrown value. */
  private _nameOf(error: unknown): string {
    if (typeof error === 'object' && error !== null) {
      const cls = (error as { constructor: abstract new (...args: never[]) => unknown })
        .constructor;
      return getFqn(cls) ?? cls.name;
    }
    return typeof error;
  }
}

/** The one step runner of the package; never exported from it. */
export const stepRunner = new StepRunner();
