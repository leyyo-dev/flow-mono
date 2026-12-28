import { defineValidator } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { machineDocs } from './machine-docs.ts';
import type { IsStateOptions } from './types.ts';

/**
 * The field holds the state of a machine: `@IsState(() => bikeMachine)`. It checks that the value
 * is one of the machine's states (not the move: that is the machine's), and tells the API
 * documents which machine the field belongs to. Its named properties:
 * - `json-schema`: `{ enum: [...states], 'x-leyyo': { stateMachine: '<machine name>' } }`;
 * - `state-machine`: `{ name, definition }`, the machine as `toJSON()` writes it without its name
 *   (guards, actions and hooks by name only), which a document writes once per machine.
 *
 * A function gives a machine defined after the class (a machine typed with the class itself).
 */
export const IsState = defineValidator<IsStateOptions>({
  fqn: FQN.of('IsState'),
  message: 'Must be a state of {{machine}}',
  scopes: ['self', 'items'],
  properties: {
    'json-schema': (options) => {
      const machine = machineDocs.resolve(options);
      return { enum: [...machine.states], 'x-leyyo': { stateMachine: machine.name } };
    },
    'state-machine': (options) => {
      const machine = machineDocs.resolve(options);
      return { name: machine.name, definition: machineDocs.of(machine) };
    },
  },
  check: (value, options) => {
    const machine = machineDocs.resolve(options);
    return (machine.states as readonly unknown[]).includes(value)
      ? undefined
      : { machine: machine.name };
  },
});
