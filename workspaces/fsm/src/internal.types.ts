import type { MachineDefaults, TransitionRule } from './types.ts';

/** A guard, an action or a hook as the machine keeps it: names only, no generics. */
export type LooseFn = (ctx: {
  machine: string;
  from: string;
  to: string;
  doc: unknown;
  payload: unknown;
}) => unknown;

/** The moves of a machine by source and target state, as the checks read them. */
export type LooseRules = Record<string, Record<string, TransitionRule>>;

/** The events of a machine: by event, the target state of each source state. */
export type LooseEvents = Record<string, Record<string, string>>;

/** A timeout as the machine keeps it. */
export interface LooseTimeout {
  readonly after: string | ((doc: unknown) => unknown);
  readonly to?: string;
  readonly action?: string;
  readonly trigger?: string;
}

/** The checked, frozen definition a machine runs on. */
export interface Definition {
  readonly name: string;
  readonly states: readonly [string, ...string[]];
  readonly initial: string;
  readonly defaults: MachineDefaults;
  readonly transitions: Readonly<LooseRules>;
  readonly events: Readonly<LooseEvents>;
  readonly timeouts: Readonly<Record<string, LooseTimeout>>;
  readonly guards: Readonly<Record<string, LooseFn>>;
  readonly actions: Readonly<Record<string, LooseFn>>;
  readonly hooks: Readonly<Record<string, LooseFn>>;
  readonly clone: (doc: unknown) => unknown;
}

/** What a definition is made of, before it is checked. */
export interface RawDefinition {
  readonly name: unknown;
  readonly states: unknown;
  readonly initial: unknown;
  readonly defaults?: unknown;
  readonly transitions: unknown;
  readonly events?: unknown;
  readonly timeouts?: unknown;
  readonly guards?: unknown;
  readonly actions?: unknown;
  readonly hooks?: unknown;
  readonly clone?: unknown;
}
