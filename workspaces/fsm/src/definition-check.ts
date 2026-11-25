import { DeveloperError } from '@leyyo/core';
import type {
  Definition,
  LooseEvents,
  LooseFn,
  LooseRules,
  RawDefinition,
} from './internal.types.ts';
import type { MachineDefaults, TransitionRule } from './types.ts';

const RULE_KEYS: ReadonlySet<string> = new Set(['guard', 'before', 'action', 'after']);

/** Checks and freezes the definitions of machines, for `define`, `fromJson` and `extend`. */
class DefinitionCheck {
  /**
   * The moves as plain copies, `true` as an empty rule; the spec of the caller is never frozen.
   * `false` (only in an extension) is dropped before.
   */
  normalize(machine: unknown, raw: unknown): LooseRules {
    if (!this._isRecord(raw)) {
      this.fail(machine, 'transitions is not an object');
    }
    const rules: LooseRules = {};
    for (const [from, targets] of Object.entries(raw)) {
      if (targets === undefined) {
        continue;
      }
      if (!this._isRecord(targets)) {
        this.fail(machine, `the moves of ${from} are not an object`);
      }
      const copy: Record<string, TransitionRule> = {};
      for (const [to, rule] of Object.entries(targets)) {
        if (rule === true) {
          copy[to] = {};
        } else if (this._isRecord(rule)) {
          copy[to] = { ...rule };
        } else {
          this.fail(machine, `the move ${from} -> ${to} is neither true nor a rule`);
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
      this.fail(undefined, 'name is not a non-empty string');
    }
    const states = this._checkStates(name, raw.states);
    if (typeof raw.initial !== 'string' || !states.includes(raw.initial)) {
      this.fail(name, `the initial state ${String(raw.initial)} is not one of the states`);
    }
    const guards = this._pool(name, 'guards', raw.guards);
    const actions = this._pool(name, 'actions', raw.actions);
    const hooks = this._pool(name, 'hooks', raw.hooks);
    const defaults = this._checkDefaults(name, raw.defaults, hooks);
    const transitions = raw.transitions as LooseRules;
    const known = new Set(states);
    for (const [from, targets] of Object.entries(transitions)) {
      if (!known.has(from)) {
        this.fail(name, `the moves name the state ${from}, which is not one of the states`);
      }
      for (const [to, rule] of Object.entries(targets)) {
        this._checkMove(name, known, from, to);
        this._checkRule(name, `${from} -> ${to}`, rule, { guards, actions, hooks });
        Object.freeze(rule);
      }
      Object.freeze(targets);
    }
    const events = this._checkEvents(name, raw.events, transitions);
    const clone = raw.clone ?? ((doc: unknown) => structuredClone(doc));
    if (typeof clone !== 'function') {
      this.fail(name, 'clone is not a function');
    }
    return Object.freeze({
      name,
      states: Object.freeze(states) as unknown as readonly [string, ...string[]],
      initial: raw.initial,
      defaults: Object.freeze({ ...defaults }),
      transitions: Object.freeze(transitions),
      events,
      guards,
      actions,
      hooks,
      clone: clone as (doc: unknown) => unknown,
    });
  }

  /** The events as frozen copies; each names a move of the matrix from a known state. */
  private _checkEvents(
    machine: string,
    raw: unknown,
    transitions: Readonly<LooseRules>,
  ): Readonly<LooseEvents> {
    const events = raw ?? {};
    if (!this._isRecord(events)) {
      this.fail(machine, 'events is not an object');
    }
    const checked: LooseEvents = {};
    for (const [event, moves] of Object.entries(events)) {
      if (event.length === 0 || !this._isRecord(moves)) {
        this.fail(machine, `the event ${event} is not an object of moves`);
      }
      const copy: Record<string, string> = {};
      for (const [from, to] of Object.entries(moves)) {
        const target = typeof to === 'string' ? to : typeof to;
        if (typeof to !== 'string' || !Object.hasOwn(transitions[from] ?? {}, to)) {
          this.fail(machine, `the event ${event} moves ${from} -> ${target}, which is not a move`);
        }
        copy[from] = to;
      }
      checked[event] = Object.freeze(copy);
    }
    return Object.freeze(checked);
  }

  private _checkDefaults(
    machine: string,
    raw: unknown,
    hooks: Readonly<Record<string, LooseFn>>,
  ): MachineDefaults {
    const defaults = raw ?? {};
    if (!this._isRecord(defaults)) {
      this.fail(machine, 'defaults is not an object');
    }
    for (const [key, hook] of Object.entries(defaults)) {
      if (key !== 'before' && key !== 'after') {
        this.fail(machine, `defaults has the unknown key ${key}`);
      }
      if (hook !== undefined && (typeof hook !== 'string' || !Object.hasOwn(hooks, hook))) {
        const shown = typeof hook === 'string' ? hook : typeof hook;
        this.fail(machine, `the default ${key} hook ${shown} is not in hooks`);
      }
    }
    return defaults;
  }

  private _checkStates(machine: string, states: unknown): string[] {
    if (!Array.isArray(states) || states.length === 0) {
      this.fail(machine, 'states is not a non-empty array');
    }
    const known: string[] = [];
    for (const state of states as unknown[]) {
      if (typeof state !== 'string' || state.length === 0) {
        this.fail(machine, 'a state is not a non-empty string');
      }
      if (known.includes(state)) {
        this.fail(machine, `the state ${state} is given twice`);
      }
      known.push(state);
    }
    return known;
  }

  private _checkMove(machine: string, known: ReadonlySet<string>, from: string, to: string): void {
    if (!known.has(to)) {
      this.fail(machine, `the move ${from} -> ${to} names a state that is not one of the states`);
    }
    if (from === to) {
      this.fail(machine, `the state ${from} moves to itself`);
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
        this.fail(machine, `the move ${move} has the unknown key ${key}`);
      }
      const pool = key === 'guard' ? pools.guards : key === 'action' ? pools.actions : pools.hooks;
      if (typeof value !== 'string' || !Object.hasOwn(pool, value)) {
        this.fail(machine, `the ${key} ${String(value)} of the move ${move} is missing`);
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
      this.fail(machine, `${kind} is not an object`);
    }
    for (const [key, fn] of Object.entries(pool)) {
      if (typeof fn !== 'function') {
        this.fail(machine, `the ${kind} entry ${key} is not a function`);
      }
    }
    return Object.freeze({ ...(pool as Record<string, LooseFn>) });
  }

  fail(machine: unknown, problem: string): never {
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

/** The one checker of the package; never exported from it. */
export const definitionCheck = new DefinitionCheck();
