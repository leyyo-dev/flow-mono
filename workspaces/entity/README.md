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

Stability: stable — follows semantic versioning from 1.0.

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
- `create`, `move` and `send` give the record as the repository does (`StoredRecord` of
  `@leyyo/entity`): `moved._revision` and `moved.updatedAt` are typed, with no cast.
- Every move writes `{ id, from, to, event?, cause? }` to the outbox under the machine's topic:
  `velo.rental.BikeState` gives `velo.rental.bike-state.moved`; `bind(..., { topic })` gives another.
- Only the fields the machine's action changed are written, with the new state.

## The field in the API documents

`@IsState` of `@leyyo/flow-fsm` on the state field says which machine it holds; the API documents
of `@leyyo/doc` then show the field's states and the machine's name, and the machine once
(`x-leyyo.stateMachines`). `bind` refuses a field whose `@IsState` names another machine
(`leyyo.flow.entity.other-machine`); a field without it is bound as before, only the documents
know nothing of its machine.

```ts
@Entity(FQN)
class RentalBike {
  @Field('leyyo.core.PlainText')
  id!: string;
  // A function: the machine is typed with the class, so it is defined after it.
  @IsState(() => bikeMachine)
  @Field('leyyo.core.PlainText')
  state!: BikeState;
}
```

## Timeouts

A state with a timeout in its machine (`timeouts: { reserved: { after: 'PT2H', to: 'available' } }`)
gets a delayed job when a record enters it, one per record (a new state replaces it). The job is
tied to the record with `recordTies` of `@leyyo/delayed-entity`: when the record left the state,
was written over, trashed or removed, the job is skipped (`record-moved-on`, ...) and nothing
changes. Otherwise it makes the timeout's move or runs its action, and sends its `trigger` topic
with the save. The application attaches a store of `@leyyo/delayed` (`DelayedRecords` of `@leyyo/delayed-records`); every
process that runs delayed jobs binds the machines.

The job of an isolated record carries the record's isolation values (in its data, its tie and its
key, so two tenants' records with one id have a job each; a job scheduled before 0.1.11 keeps
its key without the isolation and is skipped as moved on when due) and
reads and writes the record in them (`entityContext.runIn` of `@leyyo/entity` 2.0.41), since no
call of the tenant runs a job.

## Errors

| Class                     | Status | When                                               |
| ------------------------- | ------ | -------------------------------------------------- |
| `StateChangeDeniedError`  | 409    | the state field changed outside its machine        |
| `BlueprintPublishedError` | 409    | a draft saved over a published or archived version |

Developer errors: `leyyo.flow.entity.duplicate` (a machine name bound twice),
`invalid-topic` (no topic from the machine's name), `other-machine` (the field's `@IsState`
names another machine), `unknown-machine` (a timeout job of a machine
this process did not bind), `unknown-delayer` (a wake job of a delayer this process did not make).

## The blueprints of the engine on entities, its runs on records

```ts
import { delayedDelayer, entityRunIsolation, FlowBlueprintEntity } from '@leyyo/flow-entity';
import { flowEngine } from '@leyyo/flow-engine';
import { FlowRunRecords } from '@leyyo/flow-records';

// System records: leyyo_flow_runs, leyyo_flow_run_signals.
FlowRunRecords.create().configure({ store: 'main' }).attach();
// Collection leyyo_flow_blueprints; `blueprints` in configure to change it.
FlowBlueprintEntity.create().configure({ store: 'main' }).attach();
flowEngine.use({
  delayer: delayedDelayer('leyyo.flow.engine', (id, at) => flowEngine.wake(id, new Date(at))),
  isolation: entityRunIsolation, // a run keeps the tenant of its start; its steps run in it
});
```

- The runs are system records of `@leyyo/flow-records` since 2026-12-02: `entityRunStore` and
  `FlowRunRecord` are gone from this package, and the README of `@leyyo/flow-records` says how the
  runs of `flow_runs` move (a one-time copy; the old collection is never dropped by a package;
  flow-t262).
- Each setup (`FlowBlueprintEntity`, `FlowTableEntity`, `FlowTaskEntity`) is
  `create(name = 'main')`, `configure(storage)` once (`leyyo.flow.entity.configured` the second
  time) and `attach()`, which hands the store to the registry of its kind in `@leyyo/flow-engine`
  (`flowBlueprintStores`, `flowTableStores`, `flowTaskStores`) and answers it; `attach()` without
  `configure` is `leyyo.flow.entity.not-configured`. `attach()` also makes the repository, so
  `leyyo run entity.schema` and the start plan the collection (flow-t424). Setups of one kind keep
  their records in one place: another store or collection is `leyyo.flow.entity.second-place`.
- A blueprint is kept by its reference (`fqn@version`) as it was saved first; one the engine
  saves itself is `published`.
- A run of a draft goes on with the draft as it was at its start (flow-t363): its contents are kept as
  a record of their own (`fqn@version#digest`, status `pinned`), one per contents. These records are
  never removed by the package.

  **Behaviour change (2026-12-24):** a waiting run of a draft went on with the draft as it was edited
  meanwhile.

- `entityRunIsolation` keeps the isolation values of the call that starts a run (one per isolation
  name of the repositories of the process, as `entityContext.isolation` reads it) in the run, and
  runs every step in them (`entityContext.runIn`): a run woken, signalled or taken over writes the
  records of its own tenant, never of none or of another one (flow-t237). A run is read and moved
  by its id only in its own isolation: `flowEngine.find`, `cancel`, `wake` and `drive` of a call of
  another tenant answer it as missing (flow-t239); a call without isolation values (a job, the
  system) reaches any run. Blueprints and named tables are shared by every tenant.

## Named tables on entities

```ts
import { FlowTableEntity } from '@leyyo/flow-entity';

// Collection leyyo_flow_tables; `tables` in configure to change it.
const tables = FlowTableEntity.create().configure({ store: 'main' }).attach();
await tables.save('velo.tax.Rates@2', { TR: 0.2, NL: 0.21 });
// Lookup and DecisionTable read `table: 'velo.tax.Rates@2'` from the table store `main`.
```

- A table is one record (`FlowTableRecord`) by its name with its version; `save` of a kept version
  with the same contents does nothing, other contents are `leyyo.flow.entity.changed-table`: a
  change is a new version, so the flows that name the old one keep it. A name without its version
  is `leyyo.flow.entity.invalid-table-ref`.

## Human tasks on entities

```ts
import { FlowTaskEntity } from '@leyyo/flow-entity';

// Collection leyyo_flow_tasks; `tasks` in configure to change it. flowTasks runs on it.
FlowTaskEntity.create().configure({ store: 'main' }).attach();
```

A task is one record (`FlowTaskRecord`) with the filterable `status`, `users`, `roles` and
`groups`; the inbox queries the open records by each and joins them, oldest first. A task keeps
the isolation of its run (`isolation`, and the filterable `isolationKey`, read through
`entityRunIsolation`): the inbox lists only the tasks of the caller's isolation and `find` answers
no task of another one, so a role of tenant A is never a role of tenant B (`TaskNotFoundError` for
`flowTasks.complete` of another tenant; flow-t236). A person's call without isolation values lists
and answers only the tasks without a tenant (flow-t364); `flowTasks.find` and `cancel` of the system
reach them all. In an application without tenants no task has one, so every task is listed.

**Behaviour change (2026-12-24):** a person whose call carried no tenant saw and could answer the tasks of
every tenant.

## Drafts, published and archived versions

```ts
import { flowBlueprints } from '@leyyo/flow-entity';

// Kept where the blueprint store `main` of FlowBlueprintEntity keeps them, else in leyyo_flow_blueprints.
await flowBlueprints.saveDraft(blueprint); // again and again while it is a draft
await flowBlueprints.publish('velo.shop.OnOrder@2'); // checked; its triggers listen
await flowBlueprints.archive('velo.shop.OnOrder@1'); // its triggers stop; its runs go on
const kept = await flowBlueprints.find('velo.shop.OnOrder@2'); // { status, blueprint }
```

- The moves are the machine `leyyo.flow.entity.BlueprintLife` of `@leyyo/flow-fsm`:
  `draft` → `published` ⇄ `archived`; another move is `TransitionNotAllowedError`.
- A draft saved over a published or archived version is `BlueprintPublishedError` (409): a change
  is a new version.
- The triggers of a published flow listen in every pod: at once in the one that published it, in the
  others and in one that starts later at a recovery round (at the start, then every
  `FlowSettings.intervalMs`); an archived one stops the same way (flow-t382). A flow the code keeps
  with `flowEngine.start` or `activate` listens only where the code activates it (flow-t383).

  **Behaviour change (2026-12-24):** only the pod that published listened, until it stopped. Now each pod
  does, so a trigger that receives the same event in each pod gives `emit` a `key`. A flow published
  before this version is not marked as listening: archive it and publish it again once.

- `BlueprintStatusItems` lists the statuses.
- `flowBlueprints.saveSamples(ref, samples)` keeps the samples of a version's simulations with it,
  whatever its status; `find` answers them (`samples`).
- `flowBlueprints.export(refs, { withSamples })` makes the manifest of versions with the flows they
  call (`flowExports` of `@leyyo/flow-engine`); `flowBlueprints.import(manifest)` checks it first
  and keeps its flows as drafts, with their samples, leaving a version kept here as it is.
- The record store finds the latest published version of a flow (`findLatest`) for a `FlowCall`
  without a version; drafts and archived versions are skipped. Records kept before 0.1.10 (without
  `fqn`, `version` or `status`) get them at the first `findLatest` of a process, as published.
- `import` leaves a version kept here as it is, its samples too.
- Archived means its triggers stop, so no run starts by itself; the engine knows no status, so
  `flowEngine.start` with an archived (or draft) version still runs it. Refuse that where the
  application starts runs by hand.
- `delayedDelayer` wakes waiting runs with delayed jobs of `@leyyo/delayed`, which survive restarts
  and run once across pods; every process that runs delayed jobs makes the delayer with the same
  name (`leyyo.flow.entity.unknown-delayer` otherwise).
