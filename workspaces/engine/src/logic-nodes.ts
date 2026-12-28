import { DeveloperError } from '@leyyo/core';
import { conditions, type Condition } from './conditions.ts';
import { flowCalls } from './flow-calls.ts';
import { flowConnectors } from './flow-connectors.ts';
import { mergeRounds } from './merge-rounds.ts';
import { FQN } from './leyyo/namespace.ts';
import type { ConnectorContext, ConnectorResult, NodeContext } from './types.ts';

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

/** The input of a Foreach: the list, read when a round starts. */
interface ForeachInput {
  readonly items?: unknown;
}

/** What a Foreach keeps between its visits: the list of the round and the next index. */
interface ForeachState {
  readonly items: readonly unknown[];
  readonly next: number;
}

/** The input of a While: its conditions, read on every visit, and its limit. */
interface WhileInput {
  readonly all?: readonly Condition[];
  readonly any?: readonly Condition[];
  readonly maxIterations?: number;
}

const LOGIC = { kind: 'logic', version: 1, sideEffects: false } as const;

/** The built-in logic nodes, attached to the pool when the package loads. */
class LogicNodes {
  /** Attaches If, Switch, Merge, Delay, Wait, Foreach and While. */
  attach(): void {
    this._attachRepeating();
    this._attachWaiting();
    this._attachBranching();
  }

  private _attachRepeating(): void {
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('Foreach'),
      check: (inputs) => (inputs['items'] === undefined ? 'has no items' : undefined),
      ports: [
        { name: 'each', kind: 'neutral' },
        { name: 'done', kind: 'positive' },
      ],
      look: { icon: 'repeat', label: { en: 'For each' } },
      input: { type: 'object', required: ['items'] },
      execute: (ctx: ConnectorContext<ForeachInput>) => this._runForeach(ctx),
    });
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('While'),
      check: (inputs) => this._checkWhile(inputs),
      ports: [
        { name: 'loop', kind: 'neutral' },
        { name: 'done', kind: 'positive' },
        { name: 'limit', kind: 'warning' },
      ],
      look: { icon: 'loop', label: { en: 'While' } },
      input: { type: 'object', required: ['maxIterations'] },
      execute: (ctx: ConnectorContext<WhileInput>) => this._runWhile(ctx),
    });
  }

  private _attachWaiting(): void {
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('Delay'),
      check: (inputs) => (inputs['delayMs'] === undefined ? 'has no delayMs' : undefined),
      look: { icon: 'clock', label: { en: 'Delay' } },
      input: { type: 'object', required: ['delayMs'] },
      execute: (ctx: ConnectorContext<DelayInput>) => this._runDelay(ctx),
    });
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('Wait'),
      check: (inputs) =>
        inputs['signal'] === undefined || inputs['key'] === undefined
          ? 'has no signal name and key'
          : undefined,
      ports: [{ name: 'timeout', kind: 'warning' }],
      look: { icon: 'hourglass', label: { en: 'Wait for a signal' } },
      input: { type: 'object', required: ['signal', 'key'] },
      execute: (ctx: ConnectorContext<WaitInput>) => this._runWait(ctx),
    });
  }

  private _attachBranching(): void {
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('If'),
      check: (inputs) => this._checkIf(inputs),
      dynamicPorts: true,
      look: { icon: 'split', label: { en: 'If' } },
      input: { type: 'object', required: ['branches'] },
      execute: (ctx: ConnectorContext<IfInput>) => this._runIf(ctx),
    });
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('Switch'),
      check: (inputs) => (Array.isArray(inputs['cases']) ? undefined : 'has no list of cases'),
      dynamicPorts: true,
      look: { icon: 'switch', label: { en: 'Switch' } },
      input: { type: 'object', required: ['value', 'cases'] },
      execute: (ctx: ConnectorContext<SwitchInput>) => this._runSwitch(ctx),
    });
    flowConnectors.attach({
      ...LOGIC,
      fqn: FQN.of('Merge'),
      check: (inputs) =>
        inputs['mode'] === undefined || inputs['mode'] === 'all' || inputs['mode'] === 'any'
          ? undefined
          : 'has a mode other than all and any',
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
    const problem = this._checkIf({ branches });
    if (problem !== undefined) {
      this._refuse(node, problem);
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
   * the first arrival and holds the later ones of the same round (`mergeRounds`).
   */
  private _runMerge(ctx: ConnectorContext<MergeInput>): ConnectorResult<unknown> {
    const node = ctx.node;
    if (node?.entering === undefined) {
      return this._refuse(node?.id ?? '(no node)', 'runs outside a run');
    }
    const mode = ctx.input.mode ?? 'all';
    if (mode !== 'all' && mode !== 'any') {
      this._refuse(node.id, `has the unknown mode ${mode}`);
    }
    return mode === 'any'
      ? mergeRounds.any(node, node.entering)
      : mergeRounds.all(node, node.entering);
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

  /**
   * Foreach: leaves by `each` with `{ item, index }` for every item, one after the other (the last
   * node of the body leads back here), then by `done` with `{ count }`. A visit while no round
   * runs, or by an edge that does not come from the body (the body was left early), starts one with
   * the list of its input.
   */
  private _runForeach(ctx: ConnectorContext<ForeachInput>): ConnectorResult<unknown> {
    const node = ctx.node;
    if (node === undefined) {
      return this._refuse('(no node)', 'runs outside a run');
    }
    let round = (this._isEnteredAnew(node) ? null : node.state) as ForeachState | null;
    if (round === null) {
      if (!Array.isArray(ctx.input.items)) {
        this._refuse(node.id, 'has no list in items');
      }
      round = { items: ctx.input.items as readonly unknown[], next: 0 };
    }
    const index = round.next;
    if (index >= round.items.length) {
      return { port: 'done', output: { count: round.items.length }, state: null };
    }
    return {
      port: 'each',
      output: { item: round.items[index], index },
      state: { items: round.items, next: index + 1 },
    };
  }

  /**
   * While: leaves by `loop` while its conditions hold (the last node of the body leads back here),
   * then by `done`; by `limit` when they still hold after `maxIterations` loops. Entered anew, by
   * an edge that does not come from the body, it counts from the start.
   */
  private _runWhile(ctx: ConnectorContext<WhileInput>): ConnectorResult<unknown> {
    const node = ctx.node;
    if (node === undefined) {
      return this._refuse('(no node)', 'runs outside a run');
    }
    const max = ctx.input.maxIterations;
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1) {
      this._refuse(node.id, 'has no whole maxIterations from 1');
    }
    const state = (this._isEnteredAnew(node) ? null : node.state) as { done: number } | null;
    const done = state?.done ?? 0;
    const branch = {
      port: 'loop',
      ...(ctx.input.all === undefined ? {} : { all: ctx.input.all }),
      ...(ctx.input.any === undefined ? {} : { any: ctx.input.any }),
    };
    if (!this._holds(node.id, branch)) {
      return { port: 'done', output: { iterations: done }, state: null };
    }
    if (done >= max) {
      return { port: 'limit', output: { iterations: done }, state: null };
    }
    return { port: 'loop', output: { iteration: done + 1 }, state: { done: done + 1 } };
  }

  /**
   * Whether a loop is entered from outside its body while no branch of the body is on its way back:
   * the round before was left early, and what it kept is over.
   */
  private _isEnteredAnew(node: NodeContext): boolean {
    const entering = node.entering ?? [];
    const by = entering.find((e) => e.edge === node.edge);
    return by?.isBack === false && !entering.some((e) => e.isBack && e.isComing);
  }

  /** The problem of an If's inputs: branches, each with a port and known operators. */
  private _checkIf(inputs: Readonly<Record<string, unknown>>): string | undefined {
    const branches = inputs['branches'];
    if (!Array.isArray(branches)) {
      return 'has no list of branches';
    }
    for (const branch of branches as readonly Partial<Branch>[]) {
      if (typeof branch.port !== 'string') {
        return 'has a branch without a port';
      }
      const problem = this._checkConditions([...(branch.all ?? []), ...(branch.any ?? [])]);
      if (problem !== undefined) {
        return problem;
      }
    }
    return undefined;
  }

  /** The problem of a While's inputs: known operators and a whole `maxIterations` from 1. */
  private _checkWhile(inputs: Readonly<Record<string, unknown>>): string | undefined {
    const max = inputs['maxIterations'];
    if (typeof max !== 'string' && (typeof max !== 'number' || !Number.isInteger(max) || max < 1)) {
      return 'has no whole maxIterations from 1';
    }
    const all = (inputs['all'] ?? []) as readonly Condition[];
    const any = (inputs['any'] ?? []) as readonly Condition[];
    return this._checkConditions([...all, ...any]);
  }

  private _checkConditions(list: readonly Condition[]): string | undefined {
    const unknown = list.find((c) => typeof c.op !== 'string' || !conditions.isKnown(c.op));
    return unknown === undefined
      ? undefined
      : `has the unknown operator ${JSON.stringify(unknown.op)}`;
  }
}

new LogicNodes().attach();
flowCalls.attach();
