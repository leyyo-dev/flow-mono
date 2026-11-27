import { DeveloperError } from '@leyyo/core';
import type { Definition, LooseTimeout, MachineJson } from './internal.types.ts';
import type { TransitionRule } from './types.ts';

/** A timeout as JSON; `after` is left out of a document's JSON when it is a function. */
interface TimeoutJson {
  after?: string;
  to?: string;
  action?: string;
  trigger?: string;
}

class MachineJsonImpl implements MachineJson {
  write(def: Definition, strict: boolean): Record<string, unknown> {
    const { name, states, initial, defaults, transitions, events, timeouts } = def;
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
      ...(Object.keys(timeouts).length === 0
        ? {}
        : { timeouts: this._timeouts(name, timeouts, strict) }),
    };
  }

  /** The timeouts as JSON; a function in `after` has no JSON form (left out when not `strict`). */
  private _timeouts(
    machine: string,
    timeouts: Readonly<Record<string, LooseTimeout>>,
    strict: boolean,
  ): Record<string, TimeoutJson> {
    const json: Record<string, TimeoutJson> = {};
    for (const [state, timeout] of Object.entries(timeouts)) {
      const { after, ...rest } = timeout;
      if (typeof after === 'string') {
        json[state] = { ...rest, after };
      } else if (!strict) {
        json[state] = { ...rest };
      } else {
        throw new DeveloperError(
          'leyyo.flow.fsm.not-serializable',
          `The timeout of ${state} in the machine ${machine} has a function in after`,
          {
            machine,
            state,
            hint: 'A function has no JSON form, so the machine cannot be kept as JSON.',
            fix: 'Give after as an ISO 8601 duration, or keep this machine in code.',
          },
        );
      }
    }
    return json;
  }
}

/** Writes machines as JSON (`toJSON`, and for the API documents); inside this package only. */
export const machineJson: MachineJson = new MachineJsonImpl();
