<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
    ░████░██
   ░██   ░██
░████████░██ ░███████ ░██    ░██    ░██
   ░██   ░██░██    ░██░██    ░██    ░██
   ░██   ░██░██    ░██ ░██  ░████  ░██
   ░██   ░██░██    ░██  ░██░██ ░██░██
   ░██   ░██ ░███████    ░███   ░███

                      ░██   ░██   ░██
                      ░██         ░██
 ░███████ ░████████░████████░██░████████░██    ░██
░██    ░██░██    ░██  ░██   ░██   ░██   ░██    ░██
░█████████░██    ░██  ░██   ░██   ░██   ░██    ░██
░██       ░██    ░██  ░██   ░██   ░██   ░██   ░███
 ░███████ ░██    ░██   ░████░██    ░████ ░█████░██
                                               ░██
                                         ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

# @leyyo/flow-entity

A state machine of `@leyyo/flow-fsm` on the state field of an entity of `@leyyo/entity`. A move reads
the record, runs the machine and saves the result with the record's revision and an event in the
outbox, in one write. A plain `update` of the field is refused, and the timeouts of the states run
as delayed jobs of `@leyyo/delayed-entity`.

```ts
import { Entity, Repo } from '@leyyo/entity';
import { entityMachines } from '@leyyo/flow-entity';

const bikes = entityMachines.bind(bikeMachine, { entity: RentalBike, field: 'state' });

class RentalBikeRepo extends Repo<RentalBike> {
  constructor() {
    super(RentalBike, { collection: 'rental_bikes' });
  }

  protected override beforeUpdate(next: RentalBike, current: RentalBike): Promise<void> {
    bikes.checkUpdate(next, current); // the state changes only through the machine
    return Promise.resolve();
  }
}

const bike = await bikes.create({ batteryPercent: 80 }); // in the initial state
await bikes.move(bike.id, { to: 'reserved', payload: { customer: 'Aiko' } });
await bikes.send(bike.id, { event: 'pick-up' });
```

- `move` and `send` take the `revision` the caller read; without it, the one read for the move. A
  write in between fails with `RevisionConflictError`.
- Every move writes `{ id, from, to, event?, cause? }` to the outbox under the machine's topic:
  `velo.rental.BikeState` gives `velo.rental.bike-state.moved`; `bind(..., { topic })` gives another.
- Only the fields the machine's action changed are written, with the new state.

## Timeouts

A state with a timeout in its machine (`timeouts: { reserved: { after: 'PT2H', to: 'available' } }`)
gets a delayed job when a record enters it, one per record (a new state replaces it). The job is
tied to the record with `recordTies` of `@leyyo/delayed-entity`: when the record left the state,
was written over, trashed or removed, the job is skipped (`record-moved-on`, ...) and nothing
changes. Otherwise it makes the timeout's move or runs its action, and sends its `trigger` topic
with the save. The application attaches a store of `@leyyo/delayed` (`delayedJobs.use(...)`); every
process that runs delayed jobs binds the machines.

## Errors

| Class                    | Status | When                                        |
| ------------------------ | ------ | ------------------------------------------- |
| `StateChangeDeniedError` | 409    | the state field changed outside its machine |

Developer errors: `leyyo.flow.entity.duplicate` (a machine name bound twice),
`invalid-topic` (no topic from the machine's name), `unknown-machine` (a timeout job of a machine
this process did not bind).

## The runs of the engine on entities

```ts
import { delayedDelayer, entityBlueprintStore, entityRunStore } from '@leyyo/flow-entity';
import { flowEngine } from '@leyyo/flow-engine';

flowEngine.use({
  runs: entityRunStore(), // collection flow_runs; { store, runs, blueprints } to change
  blueprints: entityBlueprintStore(), // collection flow_blueprints
  delayer: delayedDelayer('leyyo.flow.engine', (id, at) => flowEngine.wake(id, new Date(at))),
});
```

- A run is one record (`FlowRunRecord`), written with the record's revision; a write of another
  revision is `RunChangedError`. Its `status`, `leaseUntil` and `signals` are filterable, so a
  signal finds the waiting runs and the recovery the stale ones by a query.
- A blueprint is kept by its reference (`fqn@version`) as it was saved first.
- `delayedDelayer` wakes waiting runs with delayed jobs of `@leyyo/delayed`, which survive restarts
  and run once across pods; every process that runs delayed jobs makes the delayer with the same
  name (`leyyo.flow.entity.unknown-delayer` otherwise).
