import { DeveloperError } from '@leyyo/core';
import { conditions, type Condition } from './conditions.ts';
import { flowConnectors } from './flow-connectors.ts';
import { FQN } from './namespace.ts';
import type { ConnectorContext, ConnectorResult } from './types.ts';

/** A branch of an `If`: the port it leads to, with conditions that all (or any) hold. */
interface Branch {
  readonly port: string;
  readonly all?: readonly Condition[];
  readonly any?: readonly Condition[];
}

/** The input of an If. */
interface IfInput {
  readonly branches?: readonly Branch[];
}

/** The input of a Switch. */
interface SwitchInput {
  readonly value?: unknown;
  readonly cases?: readonly { readonly port: string; readonly values: readonly unknown[] }[];
}

/** The input of a Merge. */
interface MergeInput {
  readonly mode?: string;
}

/** The input of a Delay. */
interface DelayInput {
  readonly delayMs?: number;
}

/** The input of a Wait: the signal, its correlation key, and how long to wait at most. */
interface WaitInput {
  readonly signal?: string;
  readonly key?: unknown;
  readonly timeoutMs?: number;
}

/** What a merge keeps between its visits. */
interface MergeState {
  readonly arrived: readonly string[];
  readonly isDone: boolean;
}

const LOGIC = { kind: 'logic', version: 1, sideEffects: false } as const;

/** The built-in logic nodes, attached to the pool when the package loads. */
class LogicNodes {
  /** Attaches If, Switch, Merge, Delay and Wait. */
  attach(): void {
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('Delay'),
      look: { icon: 'clock', label: { en: 'Delay' } },
      input: { type: 'object', required: ['delayMs'] },
      execute: (ctx: ConnectorContext<DelayInput>) => this._runDelay(ctx),
    });
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('Wait'),
      ports: [{ name: 'timeout', kind: 'warning' }],
      look: { icon: 'hourglass', label: { en: 'Wait for a signal' } },
      input: { type: 'object', required: ['signal', 'key'] },
      execute: (ctx: ConnectorContext<WaitInput>) => this._runWait(ctx),
    });
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('If'),
      dynamicPorts: true,
      look: { icon: 'split', label: { en: 'If' } },
      input: { type: 'object', required: ['branches'] },
      execute: (ctx: ConnectorContext<IfInput>) => this._runIf(ctx),
    });
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('Switch'),
      dynamicPorts: true,
      look: { icon: 'switch', label: { en: 'Switch' } },
      input: { type: 'object', required: ['value', 'cases'] },
      execute: (ctx: ConnectorContext<SwitchInput>) => this._runSwitch(ctx),
    });
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('Merge'),
      look: { icon: 'merge', label: { en: 'Merge' } },
      input: { type: 'object', properties: { mode: { enum: ['all', 'any'] } } },
      execute: (ctx: ConnectorContext<MergeInput>) => this._runMerge(ctx),
    });
  }

  /** Refuses a node whose input is not what its logic node takes: a mistake of the blueprint. */
  private _refuse(node: string, problem: string): never {
    throw new DeveloperError('leyyo.flow.engine.invalid-logic', `The node ${node} ${problem}`, {
      node,
      problem,
      hint: 'The input of a logic node is part of the blueprint, checked when the node runs.',
      fix: 'Correct the input of the node in the blueprint.',
    });
  }

  /** Whether a branch holds: all of `all`, and one of `any` when it has any. */
  private _holds(node: string, branch: Branch): boolean {
    const list = [...(branch.all ?? []), ...(branch.any ?? [])];
    for (const condition of list) {
      if (!conditions.isKnown(condition.op)) {
        this._refuse(node, `has the unknown operator ${condition.op}`);
      }
    }
    const isAll = (branch.all ?? []).every((c) => conditions.holds(c));
    const isAny = branch.any === undefined || branch.any.some((c) => conditions.holds(c));
    return isAll && isAny;
  }

  /** If: leaves by the port of the first branch that holds, else by `default`. */
  private _runIf(ctx: ConnectorContext<IfInput>): ConnectorResult<null> {
    const node = ctx.node?.id ?? '(no node)';
    const branches = ctx.input.branches;
    if (branches === undefined) {
      this._refuse(node, 'has no branches');
    }
    const found = branches.find((b) => this._holds(node, b));
    return { port: found?.port ?? 'default' };
  }

  /** Switch: leaves by the port of the first case whose values hold the value, else `default`. */
  private _runSwitch(ctx: ConnectorContext<SwitchInput>): ConnectorResult<null> {
    const cases = ctx.input.cases;
    if (cases === undefined) {
      this._refuse(ctx.node?.id ?? '(no node)', 'has no cases');
    }
    const found = cases.find((c) => c.values.includes(ctx.input.value));
    return { port: found?.port ?? 'default' };
  }

  /**
   * Merge: `all` waits until every entering edge arrived, then goes on once; `any` goes on with
   * the first arrival and holds the later ones of the same round.
   */
  private _runMerge(ctx: ConnectorContext<MergeInput>): ConnectorResult<unknown> {
    const node = ctx.node;
    if (node === undefined) {
      return this._refuse('(no node)', 'runs outside a run');
    }
    const mode = ctx.input.mode ?? 'all';
    if (mode !== 'all' && mode !== 'any') {
      this._refuse(node.id, `has the unknown mode ${mode}`);
    }
    const before = (node.state ?? { arrived: [], isDone: false }) as MergeState;
    const arrived = [...before.arrived, node.from ?? '(start)'];
    const isRoundOver = arrived.length >= node.incoming;
    if (mode === 'any') {
      const state: MergeState = isRoundOver
        ? { arrived: [], isDone: false }
        : { arrived, isDone: true };
      return before.isDone
        ? { isHeld: true, state }
        : { output: { from: node.from ?? null }, state };
    }
    return isRoundOver
      ? { output: { arrived }, state: { arrived: [], isDone: false } }
      : { isHeld: true, state: { arrived, isDone: false } };
  }

  /** Delay: waits `delayMs`, then leaves by `default`. */
  private _runDelay(ctx: ConnectorContext<DelayInput>): ConnectorResult<null> {
    const delayMs = ctx.input.delayMs;
    if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) {
      this._refuse(ctx.node?.id ?? '(no node)', 'has no delayMs of 0 or more');
    }
    return { wait: { delayMs, onTime: 'default' } };
  }

  /**
   * Wait: waits for the signal with the key (`flowEngine.signal(name, key, data)`), then leaves by
   * `default` with its data; after `timeoutMs`, by `timeout`.
   */
  private _runWait(ctx: ConnectorContext<WaitInput>): ConnectorResult<null> {
    const { signal, key, timeoutMs } = ctx.input;
    const node = ctx.node?.id ?? '(no node)';
    if (
      typeof signal !== 'string' ||
      signal.length === 0 ||
      (typeof key !== 'string' && typeof key !== 'number')
    ) {
      this._refuse(node, 'has no signal name and key');
    }
    return {
      wait: {
        signal: { name: signal, key: String(key) },
        ...(timeoutMs === undefined ? {} : { delayMs: timeoutMs }),
        onSignal: 'default',
        onTime: 'timeout',
      },
    };
  }
}

new LogicNodes().attach();
