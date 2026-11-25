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
- `machine.extend<Doc>()({ ... })` adds states and functions and changes moves (`false` removes one).
- `machine.toJSON()` and `stateMachines.fromJson(json, functions)` keep a machine in a database.
