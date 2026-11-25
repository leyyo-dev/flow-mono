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

- `workspaces/entity`: `@leyyo/flow-entity`, a machine on the state field of an entity, timed moves as delayed jobs (`x-be-component`).

Planned: `@leyyo/flow` (the run of a process, shared by the sagas and the engine), `@leyyo/flow-types` (the
blueprint and the connector descriptor) and `@leyyo/flow-engine` (the runner, the connector pool and
the logic nodes); see `docs/design.md`.

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
