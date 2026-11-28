<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
    ░████░██                                   ░████
   ░██   ░██                                  ░██
░████████░██ ░███████ ░██    ░██    ░██    ░████████░███████ ░█████████████
   ░██   ░██░██    ░██░██    ░██    ░██░██████░██  ░██       ░██   ░██   ░██
   ░██   ░██░██    ░██ ░██  ░████  ░██        ░██   ░███████ ░██   ░██   ░██
   ░██   ░██░██    ░██  ░██░██ ░██░██         ░██         ░██░██   ░██   ░██
   ░██   ░██ ░███████    ░███   ░███          ░██   ░███████ ░██   ░██   ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/flow-fsm

State machines: the states of a document and the moves between them, with named guards, actions and
hooks. A machine keeps no document; the caller reads it, asks for a move and saves the result.

```ts
import { defineNamespace } from '@leyyo/core';
import { stateMachines } from '@leyyo/flow-fsm';

const FQN = defineNamespace('velo.rental');

const bikeMachine = stateMachines.define<BikeState, RentalBike>()({
  name: FQN.of('BikeState'),
  states: BikeStateItems,
  initial: 'available',
  guards: { isCharged: ({ doc }) => doc.batteryPercent >= 20 },
  transitions: {
    available: { rented: { guard: 'isCharged' }, retired: true },
    rented: { available: true },
  },
});

const { to, doc } = await bikeMachine.transition({ from: bike.state, to: 'rented', doc: bike });
```

- A move runs: guard, default `before` hook, the move's `before`, the action on a copy of the
  document, the move's `after`, the default `after`. Anything that throws leaves the input as it was.
- `TransitionNotAllowedError` for a move the machine lacks, `TransitionRefusedError` when the guard
  says no; both are `409`.
- `listTargets(from)`, `listAllowed(from, doc)`, `isAllowed(input)` answer what is possible.
- Optional event names: `events: { 'report-damage': { available: 'in-repair' } }`, then
  `machine.send({ event: 'report-damage', from, doc })`; `listEvents(from)` lists them and
  `EventNotAllowedError` refuses an event without a move from the state.
- Timeouts of states, for example a reservation that lapses after two hours:

  ```ts
  timeouts: {
    reserved: { after: 'PT2H', to: 'available', trigger: 'velo.rental.reservation-lapsed' },
  },
  ```

  `after` is an ISO 8601 duration of weeks, days, hours, minutes and seconds, or a function of the
  document that gives one (or milliseconds). A timeout has `to` (a move of the matrix), `action` (a
  change without a move) or `trigger` (an event topic to send after the save), one at least.
  `findTimeout(state, doc)` gives its delay for a document, `fireTimeout({ state, doc })` runs it;
  the machine schedules nothing (`@leyyo/flow-entity` does).

- `machine.extend<Doc>()({ ... })` adds states and functions and changes moves (`false` removes one).
- `machine.toJSON()` and `stateMachines.fromJson(json, functions)` keep a machine in a database.
- `@IsState(() => bikeMachine)` on a DTO field: the value must be one of the machine's states, and
  the API documents of `@leyyo/doc` show the field's states, the machine's name
  (`x-leyyo-state-machine`) and the machine once (`x-leyyo-state-machines`), guards and actions by
  name. A function gives a machine defined after the class. `stateMachines.findByField(cls, field)`
  gives the machine a field names.

Developer errors: `leyyo.flow.fsm.invalid-machine` (a spec or JSON that breaks the rules),
`no-timeout` (`fireTimeout` of a state without one), `not-serializable` (`toJSON` of a machine whose
timeout has a function in `after`), `invalid-timeout` (that function gave no positive duration).
