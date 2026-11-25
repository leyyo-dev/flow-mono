import { DeveloperError } from '@leyyo/core';
import { definitionCheck } from './definition-check.ts';
import { EventNotAllowedError } from './errors/event-not-allowed.error.ts';
import { TransitionNotAllowedError } from './errors/transition-not-allowed.error.ts';
import { TransitionRefusedError } from './errors/transition-refused.error.ts';
import { isoDuration } from './iso-duration.ts';
import type { Definition, LooseEvents, LooseFn, LooseTimeout } from './internal.types.ts';
import type {
  DueTimeout,
  EventInput,
  MachineExtension,
  MachineJsonFunctions,
  MachineSpec,
  StateMachine,
  StateMachineJson,
  StateMachines,
  TransitionInput,
  TransitionResult,
  TimeoutResult,
  TransitionRule,
} from './types.ts';

class StateMachineImpl<
  S extends string,
  D,
  G extends string,
  A extends string,
  H extends string,
  V extends string,
> implements StateMachine<S, D, G, A, H, V> {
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

  listEvents(from: S): V[] {
    return Object.entries(this._def.events)
      .filter(([, moves]) => Object.hasOwn(moves, from))
      .map(([event]) => event as V);
  }

  async send(input: EventInput<S, V, D>): Promise<TransitionResult<S, D>> {
    const { event, from } = input;
    const moves = Object.hasOwn(this._def.events, event) ? this._def.events[event] : undefined;
    const to = moves !== undefined && Object.hasOwn(moves, from) ? moves[from] : undefined;
    if (to === undefined) {
      throw new EventNotAllowedError({ machine: this._def.name, event, from });
    }
    return this.transition({ from, to: to as S, doc: input.doc, payload: input.payload });
  }

  findTimeout(state: S, doc: D): DueTimeout<S> | undefined {
    const timeout = Object.hasOwn(this._def.timeouts, state)
      ? this._def.timeouts[state]
      : undefined;
    if (timeout === undefined) {
      return undefined;
    }
    const { to, action, trigger } = timeout;
    return {
      delayMs: this._delayOf(state, timeout, doc),
      ...(to === undefined ? {} : { to: to as S }),
      ...(action === undefined ? {} : { action }),
      ...(trigger === undefined ? {} : { trigger }),
    };
  }

  async fireTimeout(input: {
    readonly state: S;
    readonly doc: D;
    readonly payload?: unknown;
  }): Promise<TimeoutResult<S, D>> {
    const { state, doc, payload } = input;
    const timeout = Object.hasOwn(this._def.timeouts, state)
      ? this._def.timeouts[state]
      : undefined;
    if (timeout === undefined) {
      throw new DeveloperError('leyyo.flow.fsm.no-timeout', `The state ${state} has no timeout`, {
        machine: this._def.name,
        state,
        hint: 'Only a state with a timeout in the spec of its machine can time out.',
        fix: 'Ask findTimeout first, or add a timeout to the state.',
      });
    }
    const trigger = timeout.trigger === undefined ? {} : { trigger: timeout.trigger };
    if (timeout.to !== undefined) {
      return {
        ...(await this.transition({ from: state, to: timeout.to as S, doc, payload })),
        ...trigger,
      };
    }
    const draft = this._def.clone(doc);
    const machine = this._def.name;
    await this._call(this._def.actions, timeout.action, {
      machine,
      from: state,
      to: state,
      doc: draft,
      payload,
    });
    return { from: state, to: state, doc: draft as D, ...trigger };
  }

  extend<D2 extends D = D>(): <
    E extends string = never,
    G2 extends string = never,
    A2 extends string = never,
    H2 extends string = never,
    V2 extends string = never,
  >(
    spec: MachineExtension<S, E, D2, G, A, H, G2, A2, H2, V2>,
  ) => StateMachine<S | E, D2, G | G2, A | A2, H | H2, V | V2> {
    return <
      E extends string = never,
      G2 extends string = never,
      A2 extends string = never,
      H2 extends string = never,
      V2 extends string = never,
    >(
      spec: MachineExtension<S, E, D2, G, A, H, G2, A2, H2, V2>,
    ): StateMachine<S | E, D2, G | G2, A | A2, H | H2, V | V2> => {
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
        definitionCheck.check({
          name: spec.name,
          states,
          initial: spec.initial ?? base.initial,
          defaults: { ...base.defaults, ...spec.defaults },
          transitions: definitionCheck.normalize(spec.name, transitions),
          events: this._mergeEvents(spec.events),
          timeouts: this._mergeTimeouts(spec.timeouts),
          guards: { ...base.guards, ...spec.guards },
          actions: { ...base.actions, ...spec.actions },
          hooks: { ...base.hooks, ...spec.hooks },
          clone: spec.clone ?? base.clone,
        }),
      );
    };
  }

  toJSON(): StateMachineJson {
    const { name, states, initial, defaults, transitions, events, timeouts } = this._def;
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
      ...(Object.keys(events).length === 0 ? {} : { events: structuredClone(events) }),
      ...(Object.keys(timeouts).length === 0 ? {} : { timeouts: this._timeoutsJson(timeouts) }),
    };
  }

  /** The timeouts as JSON; a function in `after` has no JSON form. */
  private _timeoutsJson(
    timeouts: Readonly<Record<string, LooseTimeout>>,
  ): Record<string, { after: string; to?: string; action?: string; trigger?: string }> {
    const json: Record<string, { after: string; to?: string; action?: string; trigger?: string }> =
      {};
    for (const [state, timeout] of Object.entries(timeouts)) {
      const { after } = timeout;
      if (typeof after !== 'string') {
        throw new DeveloperError(
          'leyyo.flow.fsm.not-serializable',
          `The timeout of ${state} in the machine ${this._def.name} has a function in after`,
          {
            machine: this._def.name,
            state,
            hint: 'A function has no JSON form, so the machine cannot be kept as JSON.',
            fix: 'Give after as an ISO 8601 duration, or keep this machine in code.',
          },
        );
      }
      json[state] = { ...timeout, after };
    }
    return json;
  }

  /** The milliseconds of a timeout for this document. */
  private _delayOf(state: string, timeout: LooseTimeout, doc: D): number {
    const given = typeof timeout.after === 'string' ? timeout.after : timeout.after(doc);
    const ms =
      typeof given === 'number'
        ? given
        : typeof given === 'string'
          ? isoDuration.toMs(given)
          : undefined;
    if (ms === undefined || !Number.isFinite(ms) || ms <= 0) {
      throw new DeveloperError(
        'leyyo.flow.fsm.invalid-timeout',
        `The timeout of ${state} in the machine ${this._def.name} gave no positive duration`,
        {
          machine: this._def.name,
          state,
          hint: 'The function in after gives an ISO 8601 duration or milliseconds above zero.',
          fix: "Return a duration such as 'P3D', or a number of milliseconds.",
        },
      );
    }
    return ms;
  }

  /** The timeouts of this machine with the changes of an extension; `false` drops one. */
  private _mergeTimeouts(raw: unknown): Record<string, unknown> {
    const merged: Record<string, unknown> = { ...this._def.timeouts };
    for (const [state, timeout] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
      merged[state] = timeout;
    }
    return Object.fromEntries(Object.entries(merged).filter(([, t]) => t !== false));
  }

  /** The events of this machine with the changes of an extension; `false` drops a move. */
  private _mergeEvents(raw: unknown): LooseEvents {
    const changes = (raw ?? {}) as Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    const merged: LooseEvents = {};
    for (const event of new Set([...Object.keys(this._def.events), ...Object.keys(changes)])) {
      const change = changes[event] ?? {};
      const kept = Object.entries(this._def.events[event] ?? {}).filter(
        ([from]) => !Object.hasOwn(change, from),
      );
      const added = Object.entries(change).filter(([, to]) => to !== false) as [string, string][];
      if (kept.length + added.length > 0) {
        merged[event] = Object.fromEntries([...kept, ...added]);
      }
    }
    return merged;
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
    V extends string = never,
  >(
    spec: MachineSpec<S, D, G, A, H, V>,
  ) => StateMachine<S, D, G, A, H, V> {
    return <
      G extends string = never,
      A extends string = never,
      H extends string = never,
      V extends string = never,
    >(
      spec: MachineSpec<S, D, G, A, H, V>,
    ): StateMachine<S, D, G, A, H, V> => {
      const transitions = definitionCheck.normalize(spec.name, spec.transitions);
      return new StateMachineImpl(
        definitionCheck.check({ ...spec, transitions, defaults: spec.defaults ?? {} }),
      );
    };
  }

  fromJson<S extends string, D>(
    json: StateMachineJson,
    functions?: MachineJsonFunctions<S, D>,
  ): StateMachine<S, D> {
    if (typeof json !== 'object' || (json as unknown) === null) {
      definitionCheck.fail(undefined, 'the JSON is not an object');
    }
    const transitions = definitionCheck.normalize(json.name, json.transitions);
    return new StateMachineImpl(
      definitionCheck.check({
        name: json.name,
        states: json.states,
        initial: json.initial,
        defaults: json.defaults ?? {},
        transitions,
        events: json.events,
        timeouts: json.timeouts,
        guards: functions?.guards,
        actions: functions?.actions,
        hooks: functions?.hooks,
        clone: functions?.clone,
      }),
    );
  }
}

/** Makes state machines. */
export const stateMachines: StateMachines = new StateMachinesImpl();
