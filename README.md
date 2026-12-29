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

_State machines and saga workflows with compensating steps._

# @leyyo/flow-mono

Flows of the Leyyo platform: state machines over a document's status, and later the flow engine on top of them

Workspaces (each versions on its own):

| Workspace                                                                                  | Package                                                                                | What it is                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [fsm](https://github.com/leyyo-dev/flow-mono/tree/main/workspaces/fsm)                     | [`@leyyo/flow-fsm`](https://www.npmjs.com/package/@leyyo/flow-fsm)                     | state machines over the status of a document (`x-be-component`).                                                                                                                                                      |
| [saga](https://github.com/leyyo-dev/flow-mono/tree/main/workspaces/saga)                   | [`@leyyo/flow-saga`](https://www.npmjs.com/package/@leyyo/flow-saga)                   | sagas with compensating steps, moved from leyyo/saga-mono (`x-be-component`).                                                                                                                                         |
| [saga-temporal](https://github.com/leyyo-dev/flow-mono/tree/main/workspaces/saga-temporal) | [`@leyyo/flow-saga-temporal`](https://www.npmjs.com/package/@leyyo/flow-saga-temporal) | the same sagas on Temporal (`x-be-component`).                                                                                                                                                                        |
| [entity](https://github.com/leyyo-dev/flow-mono/tree/main/workspaces/entity)               | [`@leyyo/flow-entity`](https://www.npmjs.com/package/@leyyo/flow-entity)               | a machine on the state field of an entity, timed moves as delayed jobs, and the blueprints, tasks and tables of the engine on entities (`x-be-component`).                                                            |
| [types](https://github.com/leyyo-dev/flow-mono/tree/main/workspaces/types)                 | [`@leyyo/flow-types`](https://www.npmjs.com/package/@leyyo/flow-types)                 | the JSON shapes of blueprints and connector descriptors (`x-js-component`).                                                                                                                                           |
| [base](https://github.com/leyyo-dev/flow-mono/tree/main/workspaces/base)                   | [`@leyyo/flow`](https://www.npmjs.com/package/@leyyo/flow)                             | what the sagas and the engine share: the recovery host, the delayer, the queue (`x-be-component`).                                                                                                                    |
| [engine](https://github.com/leyyo-dev/flow-mono/tree/main/workspaces/engine)               | [`@leyyo/flow-engine`](https://www.npmjs.com/package/@leyyo/flow-engine)               | the flow engine: connectors, runs, logic, calls, human tasks, tables, simulation (`x-be-component`).                                                                                                                  |
| [records](https://github.com/leyyo-dev/flow-mono/tree/main/workspaces/records)             | [`@leyyo/flow-records`](https://www.npmjs.com/package/@leyyo/flow-records)             | the runs of the engine on the system records of `@leyyo/record`, on any record store (`x-be-component`). It replaced `entityRunStore` of `@leyyo/flow-entity` (2026-12-02); its README says how the runs of 0.x move. |
| [expression](https://github.com/leyyo-dev/flow-mono/tree/main/workspaces/expression)       | [`@leyyo/flow-expression`](https://www.npmjs.com/package/@leyyo/flow-expression)       | the `Expression` node on JSONata (`x-be-component`).                                                                                                                                                                  |
| [code](https://github.com/leyyo-dev/flow-mono/tree/main/workspaces/code)                   | [`@leyyo/flow-code`](https://www.npmjs.com/package/@leyyo/flow-code)                   | the `Code` node in QuickJS on WebAssembly, off by default (`x-be-component`).                                                                                                                                         |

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
