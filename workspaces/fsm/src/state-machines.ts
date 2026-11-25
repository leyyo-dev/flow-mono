import { DeveloperError } from '@leyyo/core';
import { TransitionNotAllowedError } from './errors/transition-not-allowed.error.ts';
import { TransitionRefusedError } from './errors/transition-refused.error.ts';
import type {
  MachineDefaults,
  MachineExtension,
  MachineJsonFunctions,
  MachineSpec,
  StateMachine,
  StateMachineJson,
  StateMachines,
  TransitionInput,
  TransitionResult,
  TransitionRule,
} from './types.ts';

/** A guard, an action or a hook as the machine keeps it: names only, no generics. */
type LooseFn = (ctx: {
  machine: string;
  from: string;
  to: string;
  doc: unknown;
  payload: unknown;
}) => unknown;

type LooseRules = Record<string, Record<string, TransitionRule>>;

/** The checked, frozen definition a machine runs on. */
interface Definition {
  readonly name: string;
  readonly states: readonly [string, ...string[]];
  readonly initial: string;
  readonly defaults: MachineDefaults;
  readonly transitions: Readonly<LooseRules>;
  readonly guards: Readonly<Record<string, LooseFn>>;
  readonly actions: Readonly<Record<string, LooseFn>>;
  readonly hooks: Readonly<Record<string, LooseFn>>;
  readonly clone: (doc: unknown) => unknown;
}

/** What a definition is made of, before it is checked. */
interface RawDefinition {
  readonly name: unknown;
  readonly states: unknown;
  readonly initial: unknown;
  readonly defaults?: unknown;
  readonly transitions: unknown;
  readonly guards?: unknown;
  readonly actions?: unknown;
  readonly hooks?: unknown;
  readonly clone?: unknown;
}

const RULE_KEYS: ReadonlySet<string> = new Set(['guard', 'before', 'action', 'after']);

class StateMachineImpl<
  S extends string,
  D,
  G extends string,
  A extends string,
  H extends string,
> implements StateMachine<S, D, G, A, H> {
  constructor(private readonly _def: Definition) {}

  get name(): string {
    return this._def.name;
  }

  get states(): readonly [S, ...S[]] {
    return this._def.states as readonly [S, ...S[]];
  }

  get initial(): S {
    return this._def.initial as S;
  }

  listTargets(from: S): S[] {
    return Object.keys(this._def.transitions[from] ?? {}) as S[];
  }

  async listAllowed(from: S, doc: D, payload?: unknown): Promise<S[]> {
    const allowed: S[] = [];
    for (const to of this.listTargets(from)) {
      if (await this.isAllowed({ from, to, doc, payload })) {
        allowed.push(to);
      }
    }
    return allowed;
  }

  async isAllowed(input: TransitionInput<S, D>): Promise<boolean> {
    const rule = this._findRule(input.from, input.to);
    if (rule === undefined) {
      return false;
    }
    return this._askGuard(rule, input);
  }

  async transition(input: TransitionInput<S, D>): Promise<TransitionResult<S, D>> {
    const { from, to, doc } = input;
    const rule = this._findRule(from, to);
    if (rule === undefined) {
      throw new TransitionNotAllowedError({ machine: this._def.name, from, to });
    }
    if (!(await this._askGuard(rule, input))) {
      throw new TransitionRefusedError({ machine: this._def.name, from, to, guard: rule.guard });
    }
    const { defaults, hooks, actions } = this._def;
    const payload = input.payload;
    const machine = this._def.name;
    await this._call(hooks, defaults.before, { machine, from, to, doc, payload });
    await this._call(hooks, rule.before, { machine, from, to, doc, payload });
    const draft = this._def.clone(doc);
    await this._call(actions, rule.action, { machine, from, to, doc: draft, payload });
    await this._call(hooks, rule.after, { machine, from, to, doc: draft, payload });
    await this._call(hooks, defaults.after, { machine, from, to, doc: draft, payload });
    return { from, to, doc: draft as D };
  }

  extend<D2 extends D = D>(): <
    E extends string = never,
    G2 extends string = never,
    A2 extends string = never,
    H2 extends string = never,
  >(
    spec: MachineExtension<S, E, D2, G, A, H, G2, A2, H2>,
  ) => StateMachine<S | E, D2, G | G2, A | A2, H | H2> {
    return <
      E extends string = never,
      G2 extends string = never,
      A2 extends string = never,
      H2 extends string = never,
    >(
      spec: MachineExtension<S, E, D2, G, A, H, G2, A2, H2>,
    ): StateMachine<S | E, D2, G | G2, A | A2, H | H2> => {
      const base = this._def;
      const states = [...base.states, ...(spec.states ?? [])];
      const changes = (spec.transitions ?? {}) as Readonly<
        Record<string, Readonly<Record<string, boolean | TransitionRule>> | undefined>
      >;
      const transitions: Record<string, Record<string, unknown>> = {};
      for (const state of new Set(states)) {
        const change = changes[state] ?? {};
        const kept = Object.entries(base.transitions[state] ?? {}).filter(
          ([to]) => !Object.hasOwn(change, to),
        );
        const added = Object.entries(change).filter(([, rule]) => rule !== false);
        if (kept.length + added.length > 0) {
          transitions[state] = Object.fromEntries([...kept, ...added]);
        }
      }
      return new StateMachineImpl(
        stateMachinesImpl.check({
          name: spec.name,
          states,
          initial: spec.initial ?? base.initial,
          defaults: { ...base.defaults, ...spec.defaults },
          transitions: stateMachinesImpl.normalize(spec.name, transitions),
          guards: { ...base.guards, ...spec.guards },
          actions: { ...base.actions, ...spec.actions },
          hooks: { ...base.hooks, ...spec.hooks },
          clone: spec.clone ?? base.clone,
        }),
      );
    };
  }

  toJSON(): StateMachineJson {
    const { name, states, initial, defaults, transitions } = this._def;
    const rules: Record<string, Record<string, true | TransitionRule>> = {};
    for (const [from, targets] of Object.entries(transitions)) {
      rules[from] = {};
      for (const [to, rule] of Object.entries(targets)) {
        rules[from][to] = Object.keys(rule).length === 0 ? true : { ...rule };
      }
    }
    return {
      name,
      states: [...states],
      initial,
      ...(defaults.before === undefined && defaults.after === undefined
        ? {}
        : { defaults: { ...defaults } }),
      transitions: rules,
    };
  }

  /** The rule of the move, or `undefined` when the machine has no such move. */
  private _findRule(from: string, to: string): TransitionRule | undefined {
    return Object.hasOwn(this._def.transitions, from)
      ? Object.hasOwn(this._def.transitions[from] ?? {}, to)
        ? this._def.transitions[from]?.[to]
        : undefined
      : undefined;
  }

  private async _askGuard(rule: TransitionRule, input: TransitionInput<S, D>): Promise<boolean> {
    if (rule.guard === undefined) {
      return true;
    }
    const answer = await this._call(this._def.guards, rule.guard, {
      machine: this._def.name,
      from: input.from,
      to: input.to,
      doc: input.doc,
      payload: input.payload,
    });
    return answer === true;
  }

  /** Calls the function of the pool by its name; checked when the machine was made. */
  private _call(
    pool: Readonly<Record<string, LooseFn>>,
    name: string | undefined,
    ctx: Parameters<LooseFn>[0],
  ): unknown {
    const fn = name === undefined ? undefined : pool[name];
    return fn?.(ctx);
  }
}

class StateMachinesImpl implements StateMachines {
  define<S extends string, D>(): <
    G extends string = never,
    A extends string = never,
    H extends string = never,
  >(
    spec: MachineSpec<S, D, G, A, H>,
  ) => StateMachine<S, D, G, A, H> {
    return <G extends string = never, A extends string = never, H extends string = never>(
      spec: MachineSpec<S, D, G, A, H>,
    ): StateMachine<S, D, G, A, H> => {
      const transitions = this.normalize(spec.name, spec.transitions);
      return new StateMachineImpl(
        this.check({ ...spec, transitions, defaults: spec.defaults ?? {} }),
      );
    };
  }

  fromJson<S extends string, D>(
    json: StateMachineJson,
    functions?: MachineJsonFunctions<S, D>,
  ): StateMachine<S, D> {
    if (typeof json !== 'object' || (json as unknown) === null) {
      this._fail(undefined, 'the JSON is not an object');
    }
    const transitions = this.normalize(json.name, json.transitions);
    return new StateMachineImpl(
      this.check({
        name: json.name,
        states: json.states,
        initial: json.initial,
        defaults: json.defaults ?? {},
        transitions,
        guards: functions?.guards,
        actions: functions?.actions,
        hooks: functions?.hooks,
        clone: functions?.clone,
      }),
    );
  }

  /**
   * The moves as plain copies, `true` as an empty rule; the spec of the caller is never frozen.
   * `false` (only in an extension) is dropped before.
   */
  normalize(machine: unknown, raw: unknown): LooseRules {
    if (!this._isRecord(raw)) {
      this._fail(machine, 'transitions is not an object');
    }
    const rules: LooseRules = {};
    for (const [from, targets] of Object.entries(raw)) {
      if (targets === undefined) {
        continue;
      }
      if (!this._isRecord(targets)) {
        this._fail(machine, `the moves of ${from} are not an object`);
      }
      const copy: Record<string, TransitionRule> = {};
      for (const [to, rule] of Object.entries(targets)) {
        if (rule === true) {
          copy[to] = {};
        } else if (this._isRecord(rule)) {
          copy[to] = { ...rule };
        } else {
          this._fail(machine, `the move ${from} -> ${to} is neither true nor a rule`);
        }
      }
      rules[from] = copy;
    }
    return rules;
  }

  /** Checks a definition and freezes it; shared by `define`, `fromJson` and `extend`. */
  check(raw: RawDefinition): Definition {
    const name = raw.name;
    if (typeof name !== 'string' || name.length === 0) {
      this._fail(undefined, 'name is not a non-empty string');
    }
    const states = this._checkStates(name, raw.states);
    if (typeof raw.initial !== 'string' || !states.includes(raw.initial)) {
      this._fail(name, `the initial state ${String(raw.initial)} is not one of the states`);
    }
    const guards = this._pool(name, 'guards', raw.guards);
    const actions = this._pool(name, 'actions', raw.actions);
    const hooks = this._pool(name, 'hooks', raw.hooks);
    const defaults = this._checkDefaults(name, raw.defaults, hooks);
    const transitions = raw.transitions as LooseRules;
    const known = new Set(states);
    for (const [from, targets] of Object.entries(transitions)) {
      if (!known.has(from)) {
        this._fail(name, `the moves name the state ${from}, which is not one of the states`);
      }
      for (const [to, rule] of Object.entries(targets)) {
        this._checkMove(name, known, from, to);
        this._checkRule(name, `${from} -> ${to}`, rule, { guards, actions, hooks });
        Object.freeze(rule);
      }
      Object.freeze(targets);
    }
    const clone = raw.clone ?? ((doc: unknown) => structuredClone(doc));
    if (typeof clone !== 'function') {
      this._fail(name, 'clone is not a function');
    }
    return Object.freeze({
      name,
      states: Object.freeze(states) as unknown as readonly [string, ...string[]],
      initial: raw.initial,
      defaults: Object.freeze({ ...defaults }),
      transitions: Object.freeze(transitions),
      guards,
      actions,
      hooks,
      clone: clone as (doc: unknown) => unknown,
    });
  }

  private _checkDefaults(
    machine: string,
    raw: unknown,
    hooks: Readonly<Record<string, LooseFn>>,
  ): MachineDefaults {
    const defaults = raw ?? {};
    if (!this._isRecord(defaults)) {
      this._fail(machine, 'defaults is not an object');
    }
    for (const [key, hook] of Object.entries(defaults)) {
      if (key !== 'before' && key !== 'after') {
        this._fail(machine, `defaults has the unknown key ${key}`);
      }
      if (hook !== undefined && (typeof hook !== 'string' || !Object.hasOwn(hooks, hook))) {
        const shown = typeof hook === 'string' ? hook : typeof hook;
        this._fail(machine, `the default ${key} hook ${shown} is not in hooks`);
      }
    }
    return defaults;
  }

  private _checkStates(machine: string, states: unknown): string[] {
    if (!Array.isArray(states) || states.length === 0) {
      this._fail(machine, 'states is not a non-empty array');
    }
    const known: string[] = [];
    for (const state of states as unknown[]) {
      if (typeof state !== 'string' || state.length === 0) {
        this._fail(machine, 'a state is not a non-empty string');
      }
      if (known.includes(state)) {
        this._fail(machine, `the state ${state} is given twice`);
      }
      known.push(state);
    }
    return known;
  }

  private _checkMove(machine: string, known: ReadonlySet<string>, from: string, to: string): void {
    if (!known.has(to)) {
      this._fail(machine, `the move ${from} -> ${to} names a state that is not one of the states`);
    }
    if (from === to) {
      this._fail(machine, `the state ${from} moves to itself`);
    }
  }

  private _checkRule(
    machine: string,
    move: string,
    rule: TransitionRule,
    pools: Record<'guards' | 'actions' | 'hooks', Readonly<Record<string, LooseFn>>>,
  ): void {
    for (const [key, value] of Object.entries(rule)) {
      if (!RULE_KEYS.has(key)) {
        this._fail(machine, `the move ${move} has the unknown key ${key}`);
      }
      const pool = key === 'guard' ? pools.guards : key === 'action' ? pools.actions : pools.hooks;
      if (typeof value !== 'string' || !Object.hasOwn(pool, value)) {
        this._fail(machine, `the ${key} ${String(value)} of the move ${move} is missing`);
      }
    }
  }

  private _isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private _pool(machine: string, kind: string, pool: unknown): Readonly<Record<string, LooseFn>> {
    if (pool === undefined) {
      return Object.freeze({});
    }
    if (typeof pool !== 'object' || pool === null) {
      this._fail(machine, `${kind} is not an object`);
    }
    for (const [key, fn] of Object.entries(pool)) {
      if (typeof fn !== 'function') {
        this._fail(machine, `the ${kind} entry ${key} is not a function`);
      }
    }
    return Object.freeze({ ...(pool as Record<string, LooseFn>) });
  }

  private _fail(machine: unknown, problem: string): never {
    throw new DeveloperError(
      'leyyo.flow.fsm.invalid-machine',
      `The state machine ${typeof machine === 'string' ? machine : '(no name)'} is not valid: ${problem}`,
      {
        machine: typeof machine === 'string' ? machine : undefined,
        problem,
        hint: 'A machine names only its own states and only functions given with it; a state never moves to itself.',
        fix: 'Add the missing state or function to the spec (or to the functions of fromJson), or remove the move that names it.',
      },
    );
  }
}

const stateMachinesImpl = new StateMachinesImpl();

/** Makes state machines. */
export const stateMachines: StateMachines = stateMachinesImpl;
