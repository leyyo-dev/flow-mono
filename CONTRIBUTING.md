# Contributing

A Leyyo monorepo (the leyyo `mon` rules). Its packages live in `workspaces/<folder>` and share one
version; the root `workspaces` field lists them in build order. The developer tools (bump, commit,
publish, banner, generate) come from the global leyyo CLI (`npm i -g @leyyo/cli-runner`); nothing
a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry; it is a peer dependency of every package, and a dev
  dependency for its own tests.
- `@leyyo/cqrs` (leyyo/cqrs-mono), `@leyyo/entity` (leyyo/entity-mono) and `@leyyo/util-retry`
  (leyyo/util-mono) come from the registry; they are peer dependencies of `@leyyo/flow-saga` and
  dev dependencies for its tests.
- `@leyyo/delayed` and `@leyyo/delayed-entity` (leyyo/delayed-mono) come from the registry; they are
  peer dependencies of `@leyyo/flow-entity` and dev dependencies for its tests.
- `@leyyo/record` (leyyo/entity-mono) comes from the registry; it is a peer dependency of
  `@leyyo/flow-records` and a dev dependency for its tests and those of `@leyyo/flow-entity`. The
  records' server tests use the record stores and drivers of entity-mono, sql-mono and
  document-mono (dev dependencies) on the `ly-*` containers of leyyo/docker-compose.
- Inside this repository packages resolve to their source through the `@leyyo/flow-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.
  Every Leyyo monorepo has its own condition, so packages of another one resolve to their `dist/`.

## Code

English, JSDoc on every export, `.ts` extensions in relative imports, `import type`, full
strictness, no `any`, standard TC39 decorators, `@leyyo/core` imported first. FQNs come from each
package's `src/leyyo/namespace.ts` (prefix `leyyo.flow.fsm` in `workspaces/fsm`, made with `leyyo g fqn leyyo.flow.fsm -w fsm`), never
typed by hand: `@Fqn(FQN)`, `@ErrorDef(FQN, { ... })` and `@Config(FQN, ...)` add the class name,
`FQN.of('X')` names anything else.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, named by their id
  (`[flow-t12] ...`, numbers from `commands/next-id.cjs` of leyyo/common-mono).
- `describe`/`test` are imported from `vitest` (never `it`); assertions use `node:assert`
  (`import { strict as assert } from 'node:assert'`), never Vitest's `expect`.
- Test runs are quiet: test workers write nothing to stdout (`vitest.setup.ts`).
- `npm run test:dist` runs the tests on the built packages (after `npm run build`);
  `LEYYO_TEST_MODE` is `dist` then, `source` otherwise (`vitest.shared.ts`). What a package exports
  is imported by its name, never from `../src/...`; a test reaches an internal through the public
  API where it can (the repository of the runs through `repositories.find(SagaRun)`, the run store's
  reset through `sagas.$testReset()`, never `../src/run-store.ts`). A test that needs an internal
  module itself is a test of the sources only: it is skipped under `dist` (`test.skipIf(IS_DIST)` /
  `describe.skipIf(IS_DIST)`, `IS_DIST = process.env['LEYYO_TEST_MODE'] === 'dist'`) and loads the
  module with `await import(...)` in a `beforeAll` or in the test, never with a static import,
  which would register the package's classes a second time beside the built copy (`FQN "…" is
already used`) (2026-12-23).
- A run against the real servers is recorded in `docs/real-runs.json`: every suite gated on a
  server's keys says what it runs against (`vitestKit.useRealRun(...)` of `@leyyo/test/vitest`,
  first in its `describe`). Record with a full run, the server keys set and `LEYYO_REAL_RUNS=1`
  (`LEYYO_REAL_RUNS=1 npm test`), never with a filter (`-t`, one file): the line counts the tests
  that ran. Without the switch nothing is written.

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of
each package it changes and leaves the others as they are. Stage the files (`git add`), then
`leyyo commit "<message>"` raises the build number of the changed packages when needed
(`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook
(`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves
the version of a package that did not change.
