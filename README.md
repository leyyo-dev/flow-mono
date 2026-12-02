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

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

# @leyyo/flow-mono

Flows of the Leyyo platform: state machines over a document's status, and later the flow engine on top of them

Workspaces (each versions on its own):

- `workspaces/fsm`: `@leyyo/flow-fsm`, state machines over the status of a document (`x-be-component`).

- `workspaces/saga`: `@leyyo/flow-saga`, sagas with compensating steps, moved from leyyo/saga-mono (`x-be-component`).

- `workspaces/saga-temporal`: `@leyyo/flow-saga-temporal`, the same sagas on Temporal (`x-be-component`).

- `workspaces/entity`: `@leyyo/flow-entity`, a machine on the state field of an entity, timed moves as delayed jobs, and the blueprints, tasks and tables of the engine on entities (`x-be-component`).

- `workspaces/types`: `@leyyo/flow-types`, the JSON shapes of blueprints and connector descriptors (`x-js-component`).

- `workspaces/base`: `@leyyo/flow`, what the sagas and the engine share: the recovery host, the delayer, the queue (`x-be-component`).

- `workspaces/engine`: `@leyyo/flow-engine`, the flow engine: connectors, runs, logic, calls, human tasks, tables, simulation (`x-be-component`).

- `workspaces/records`: `@leyyo/flow-records`, the runs of the engine on the system records of
  `@leyyo/entity-records`, on any entity store (`x-be-component`). It replaced `entityRunStore` of
  `@leyyo/flow-entity` (2026-12-02); its README says how the runs of 0.x move.

- `workspaces/expression`: `@leyyo/flow-expression`, the `Expression` node on JSONata (`x-be-component`).

- `workspaces/code`: `@leyyo/flow-code`, the `Code` node in QuickJS on WebAssembly, off by default (`x-be-component`).

## Which one

- **A state machine** (`@leyyo/flow-fsm`, `@leyyo/flow-entity`) when a document has a status and
  rules on how it may change: it checks one move at a time and keeps no state of its own; the
  record keeps the status, and nothing runs between moves but the timeouts of a state.
- **A saga** (`@leyyo/flow-saga`) when one business step spans several services and has no
  transaction across them: its steps are commands written in code, run in order, and the completed
  ones are undone by their compensations when a later one fails.
- **The flow engine** (`@leyyo/flow-engine`) when the process has branches, loops, waits, signals,
  human tasks or flows that call flows, or when it is drawn and changed as data: a blueprint is
  kept with its versions and published without a deploy, and a run keeps the version it started
  with.

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
