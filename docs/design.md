# Design

## 1. The repository

flow-mono holds the flows of Leyyo (the user, 2026-11-25): state machines over the status of a
document first, then the flow engine (a process of steps with branches, waits and signals) on top
of them. It started from a draft of a state machine (zero dependencies, `.fork()`, JSON
import/export); what was kept and what changed is in section 2.

| Workspace                     | Package              | What                                                                                                                                    |
| ----------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaces/fsm`              | `@leyyo/flow-fsm`    | the state machine; depends only on `@leyyo/core`                                                                                        |
| `workspaces/saga`             | `@leyyo/flow-saga`   | sagas: steps as commands with compensations (section 5); moved from leyyo/saga-mono on 2026-11-25, where it was `@leyyo/saga`           |
| `workspaces/entity` (planned) | `@leyyo/flow-entity` | a machine tied to the status field of an entity of `@leyyo/entity`; the run store and the blueprint store on entities                   |
| `workspaces/base` (planned)   | `@leyyo/flow`        | the run of a process: its record, lease, recovery and deadlines, taken out of `@leyyo/flow-saga` and shared by the sagas and the engine |
| `workspaces/types` (planned)  | `@leyyo/flow-types`  | the blueprint and the connector descriptor as plain JSON types, an `x-js-component` without dependencies that an editor reads too       |
| `workspaces/engine` (planned) | `@leyyo/flow-engine` | the runner, the connector pool and the built-in logic nodes (section 4.1)                                                               |

No `flow-contracts`, like the other area monorepos (cqrs, rule). There are no connector packages
in flow-mono: the engine knows no channel (section 4.1).

## 2. The state machine (`@leyyo/flow-fsm`)

Decided 2026-11-25:

- **Stateless.** A machine keeps no document and no state: `transition({ from, to, doc, payload })`
  returns `{ from, to, doc }`, the caller saves it. The draft's in-process lock
  (`#isTransitioning`) protected one process only; with several pods the record's revision (or a
  CAS) decides, so concurrency belongs to `@leyyo/flow-entity`.
- **A copy, never a half change.** Guards and `before` hooks read the input document; the action
  and the `after` hooks work on a copy (`structuredClone`, or the spec's `clone`). An error anywhere
  reaches the caller and nothing changed. The draft cloned and froze the document on every read; a
  machine clones once per move and freezes nothing (`DeepReadonly` only in the types).
- **Order of a move:** guard, default `before`, move's `before`, action, move's `after`, default
  `after`. `after` hooks run before the caller saves; a side effect that must follow the save (an
  event, a mail) goes through the outbox of the store, not a hook.
- **Moves as a matrix.** `from -> to`, `true` or a rule naming functions of the pools. No events (a
  name for a move) for now; the engine may need them (section 4). A state never moves to itself; a
  state without moves is final.
- **Names checked twice:** the types allow only names of the pools (`NoInfer`), and every machine
  (defined, extended or made of JSON) is checked at creation: a `DeveloperError`
  `leyyo.flow.fsm.invalid-machine` with the problem.
- **Extension** (`fork` of the draft) is `extend<Doc>()(spec)`: two calls, because a given type
  argument stops TypeScript from inferring the others; `false` removes a move.
- **JSON** is `toJSON()` / `stateMachines.fromJson(json, functions)`; the JSON from a database is
  checked as strictly as a spec.
- **Errors:** `TransitionNotAllowedError` (no such move, also an unknown state read from a store)
  and `TransitionRefusedError` (the guard said no), both `ConflictError`s.
- No hooks of `@leyyo/core` yet (`prd.2.1` asks them of pooled packages); the machine's own hooks
  and functions are its extension points.

## 3. Timed moves (proposal, not decided)

Proposed by the session that designed the delayed jobs, 2026-11-25; they live in leyyo/delayed-mono
(`docs/design.md` sections 4 and 5; todo delayed-7, `@leyyo/delayed-entity`, and delayed-2):

- `flow-fsm` stays pure: a state may declare a timeout as data only (`after: 'P3D'`, `to:
'expired'`); the core schedules nothing.
- `flow-entity` makes a deferred job tied to the record (`onDelete: 'cascade'`) when the record
  enters the state and cancels it when the record leaves it. The job runs the move with the
  record's revision, so a record that moved on makes it a no-op, not an error.
- The waits of the engine (`wait 3 hours`, `wait until ...`) are deferred jobs tied to the flow
  run's record too, never a timer or a queue of flow-mono's own.

What flow-mono needs from the job contract, already written into delayed-7 and delayed-2: the
expected state (or revision) carried by the job, and a skip told with its reason (a result and a
hook). The deadlines of a saga run and of a waiting step (flow-28, flow-29) use the same jobs.
`@leyyo/delayed` is written (2026-11-25): `delayedJobs.schedule` / `reschedule` / `cancel`, a job
class with `findSkipReason(ctx)` (where `flow-entity` checks that the record is still in the
state), and `delayedJobs.hook({ finished })`, which tells a skip with its reason.

## 4. The flow engine (analysis of the draft, 2026-11-25)

A second draft describes a visual flow platform (Node-RED canvas, Camunda-like gates, BullMQ,
PostgreSQL, a front end, a `hub` SDK, a rule engine, i18n templates, export/import, ERP layers). The
split proposed for it, not decided:

- **leyyo builds the engine as a library:** the blueprint (nodes, ports, edges) as types, the
  runner, the connector contract (`execute`, `listen`), the gates (if/switch, foreach, while with
  limits, retry, delay, merge `any`/`all`, wait for a signal), the error port, export/import with a
  preflight check. Front-end agnostic: no canvas.
- **The application builds what is drawn and what is its business:** the editor, an inbox of
  approvals, staging of changes waiting for approval, and business layers (sequences, a document
  vault, merging customers) belong to the application built on the engine, never to leyyo; the
  engine gives them the types, the descriptors and the hooks they need.
- **No new infrastructure; the areas that exist are used** (`prd.5.4`): queue-mono instead of
  BullMQ directly, entity-mono for the runs and the `hub` (its repositories, isolation and
  validation), delayed jobs of leyyo/delayed-mono for delays and waits (section 3), the filter operators of `pag` or
  rule-mono for conditions, i18n-mono and template-mono for `$ref` texts, the config of app-mono for
  `$config`, history-mono for the audit trail, `@leyyo/flow-saga` for compensations.

Objections to the draft:

- The state of a run, the counter of an `all` gate and the lock of an `any` gate cannot live in
  Redis (`cas.1.3`); they are part of the run's record, with its revision.
- An `any` gate that ignores late branches still lets them run their side effects; it must cancel
  them, or say that it doesn't.
- Every step runs at least once (a queue redelivers), so connectors are idempotent by a step key,
  like the steps of a saga.
- Secrets put into strings (`"{{$config.RESEND_API_KEY}}"`) end up in logs and errors; a connector
  declares the secrets it needs and gets them as values, never through text templates.
- A run keeps the version of the blueprint it started with; publishing version 4 never changes a
  run of version 3.
- Values are kebab-case literals (`waiting-for-signal`, `open`), never upper case.
- `pnpm` is `npm` workspaces in leyyo.

### 4.1 Connectors and the parts attached (the user, 2026-11-25)

The engine knows nothing of email, SMS, HTTP or any other channel. It keeps a pool of connectors
that the developer attaches at start-up (`flowConnectors.attach(...)`); only the logic nodes are
built in. No connector package is part of flow-mono; ready connectors may come later as small,
optional packages, and the engine still knows none of them.

A connector describes itself when it is attached:

- **identity:** an FQN and a version; a blueprint names `connector@version`, so version 2 of a
  connector never changes the flows built on version 1;
- **kind:** `trigger`, `action`, `transform` or `logic`, which also decides how it runs:
  `execute()` per step, `listen()` for a trigger that keeps a connection open, started and stopped
  with the lifecycle of `@leyyo/core`;
- **ports:** `default` and `error` on every node, plus its own (`if_0`, `each`, `done`, ...);
- **input and output:** a leyyo DTO class, from which the engine derives the JSON Schema for an
  editor and checks the values at run time with the same rules, or a JSON Schema written by hand;
  never both kept apart (decided 2026-11-25);
- **secrets:** the `$config` keys it needs, given to it as values, never part of its input or of
  a text template;
- **defaults:** a timeout and a retry policy (`@leyyo/util-retry`);
- **look:** hints only, all optional: an icon name, a colour and labels. The colour comes from the
  kind by default and a connector may change it, so a palette stays consistent (decided
  2026-11-25). leyyo carries them and draws nothing.

The built-in logic nodes (if, switch, foreach, while, merge `any` / `all`, wait for a signal,
delay, retry) describe themselves the same way, so an editor lists them like any connector.

State and time are attached too; the engine and its logic nodes never keep them themselves:

| Part         | Does                                                                                                    | Attached by default / in production         |
| ------------ | ------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| run store    | the record of a run: node outputs, gate counters, loop cursors, waiting signals, its lease and revision | memory / `@leyyo/flow-entity`               |
| delayer      | delays, `delayMs` of a while, timeouts, deadlines                                                       | in process / leyyo/delayed-mono (delayed-7) |
| signal index | the run waiting for a `correlationKey`                                                                  | a query of the run store                    |
| queue        | spreads steps over pods                                                                                 | in process / leyyo/queue-mono               |

A run is one record: a node never gets a store of its own, it reads and writes its share through
the step's context (`ctx.state`), and the whole run is written once per step with its revision.
Stores per node would leave a run half written when a pod dies between two of them (a branch done
but its gate not counted). Connectors may use `ctx.state` too but stay stateless by default. The
sagas use the same run store (`@leyyo/flow`).

### 4.2 Flows that call flows (the user, 2026-11-25)

A node may call another flow. The engine then finds a published version of that flow by its name,
so blueprints are kept with their versions; yet the engine does not own where:

- **The blueprint store is attached** like the run store (section 4.1): in memory for tests and for
  flows defined in code (as sagas are today), on entities in production (`@leyyo/flow-entity`).
  A blueprint record's `draft`, `published` and `archived` are moved by a machine of
  `@leyyo/flow-fsm`. A published version never changes; a change is a new version.
- **A published flow looks like a connector to its caller:** it declares its input and output
  schema, an editor lists it like any node, and its input is checked with the same rules.
- **The call is a built-in logic node, `flow-call`, and the callee is a run of its own** with its
  own record, naming the calling run and node. Running it inside the caller's record would grow
  that record without end and make nested calls unmanageable.
- **Two modes:** _wait_, where the caller waits like a node waiting for a signal and the callee's
  output comes through `default`, its failure through `error`; and _start_, where the caller goes
  on at once.
- **The version is pinned:** the caller names `flowFqn@3`, or "the latest published", which is
  resolved when the callee starts and pinned for that run; a new version of the callee never
  changes a running call.
- **Cycles and depth:** a flow that calls itself through others (A calls B, B calls A) is refused
  when it is published; at run time a depth limit with a generous documented default, which the
  config can change (`prd.6.1`), stops what the check cannot see (a callee named by a setting).
- **Cancellation and isolation:** cancelling a run cancels the runs it waits for; `$ctx` (tenant,
  `sub`) passes to the callee, which never runs in another tenant.
- **Export and import:** the manifest of an export lists the flows a flow calls, and the preflight
  check of an import looks for them like for connectors.

## 5. Sagas (`@leyyo/flow-saga`)

Moved from leyyo/saga-mono on 2026-11-25 (the user: nobody used it yet), with its FQN prefix changed
from `leyyo.saga` to `leyyo.flow.saga` and its package from `@leyyo/saga` to `@leyyo/flow-saga`. Its
tests keep their ids (`saga-t*`). The engine (section 4) is to share its run record, lease and
recovery instead of writing them again (flow-22).

Status: 2026-11-18. The base package is built; the open work is in the `flow` section of leyyo/common-mono `docs/todo.md`.

### 5.1 Goal and scope

A saga (a process manager) carries a business process over several services: placing an order
reserves stock, charges the card and ships the parcel, each in the service that owns it. There is
no transaction across them, so every step that can be undone has a compensating step, and when a
later step fails the completed ones are undone in reverse order. This is leyyo/common-mono's todo
[48], built on `@leyyo/cqrs` (leyyo/cqrs-mono) and the outbox of `@leyyo/entity`
(leyyo/entity-mono).

### 5.2 Packages

| Package            | Holds                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| `@leyyo/flow-saga` | `sagas.define`, the driver, the run entity `SagaRun`, `SagaSettings`, `SagaHost` and its recovery |

### 5.3 Decisions (the user, 2026-11-18)

- **Orchestration, not choreography.** A saga definition lists its steps in order; the driver
  runs them. Each step sends a command through `commands.send` of `@leyyo/cqrs`, so a step is
  handled in the process or routed to the service that owns it, with the validation, the log line,
  the metrics and the span of the bus. A step may have a compensating command.
- **Compensation in reverse order.** On a failure the completed steps are undone from the last one
  back, each with its compensating command; a step without one is skipped.
- **The state is an entity record.** Every run is a record of `leyyo.flow.saga.SagaRun` in the
  application's entity store, written after every step (and before every try) with its revision.
  Its end events go to the entity outbox in the same transaction as its last state.
- **Only commands that answer, for now.** The first version drives steps whose command answers
  synchronously: a local handler or the HTTP transport. Waiting for a reply from a queue is later
  (cqrs-mono todo [1]). `@leyyo/cqrs` exposes `canCarryQueries` on a transport but no way to ask
  which transport a class is routed to, so a step routed to a queue (which answers only the id of
  its job) cannot be told apart and is not refused; the README says so.

Decided while building (Claude, 2026-11-18; the user may change them):

- **Refusal or runtime failure.** `sagas.isRetryable`: a `DeveloperError` and an error with a 4xx
  status (but 408 and 429) are refusals; everything else (5xx, timeouts, errors without a status,
  native errors of libraries) is a runtime failure. A step may pass its own `isRetryable`.
- **A refused step is not undone; a step that failed at runtime is.** A refusal means the handler
  did nothing. After its last try, a runtime failure leaves the effect unknown (the call may have
  timed out after the work was done), so its compensation runs too; a compensating command must do
  nothing harmful when there is nothing to undo.
- **Retries** use `retryTool` of `@leyyo/util-retry` (its `check`, `delayOf`, `wait`): the step's
  `retry`, else `SagaSettings.retryTimes` (3), `retryDelayMs` (200), `retryMaxDelayMs` (10 000).
  The tries of a step are kept in the run (`attempts`), so they go on counting after a takeover.
- **A compensation that keeps failing** (a refusal, or a runtime failure after its tries) stops the
  run as `failed`, logged as an error, with its end event; the steps before it are left as they
  are, for a person.
- **Timeouts** per try (`timeoutMs`), a `SagaStepTimeoutError` (a `BaseError` without status, so a
  runtime failure). The command may still finish later; the step's key keeps it idempotent.
- **Idempotent start.** `start(data, { id })` with an id used before answers that run as it is and
  starts nothing; the id of a run of another saga is `leyyo.flow.saga.id-taken`.
- **Steps that changed.** A run keeps the names of its steps; a run whose saga has other steps now
  ends `failed` (`leyyo.flow.saga.steps-changed`, logged), never runs the wrong step.
- **No hooks of the hook system.** `@leyyo/flow-saga` has no pool, so `prd.2.1` does not ask for hooks;
  its extension points are the step functions (`run`, `compensate`, `isRetryable`), the settings,
  the storage (`sagas.configure`) and the end events.

### 5.4 The run record

`leyyo.flow.saga.SagaRun` (`softDelete: false`, ids given by the driver), collection `saga_runs` of the
store `main` unless `sagas.configure` says otherwise:

| Field                 | What it is                                                                        |
| --------------------- | --------------------------------------------------------------------------------- |
| `id`                  | given to `start`, else a UUID                                                     |
| `saga`                | the FQN of the saga (filterable)                                                  |
| `status`              | `SagaStatus` (filterable)                                                         |
| `step`                | running: the next step to run; compensating: the next step to undo, counting down |
| `steps`               | the names of the steps when the run started                                       |
| `data`                | what the run was started with                                                     |
| `results`             | what each completed step returned, by step name                                   |
| `error`               | the error that started the compensation: step, name (`SagaRunError`), message     |
| `compensationError`   | the error of the compensation that failed                                         |
| `attempts`            | the tries of the current step                                                     |
| `owner`, `leaseUntil` | the driver that holds the run and until when (filterable, sortable)               |
| `finishedAt`          | when it ended                                                                     |

Plus the system fields of the repository (`createdAt`, `updatedAt`, `_revision`, ...). The FQN
starts with `leyyo.`, which `@leyyo/entity` refuses to applications (a broker refuses those
topics); the package passes the repository option `leyyoOwned`, added to entity-mono for it. The
entity writes no record events of its own (no trash, no pair fields, no relations to it).

### 5.5 Driving and recovery

- A driver writes the run before every try (`attempts`, `owner`, `leaseUntil = now +
SagaSettings.leaseMs`) and after every step (`step`, `results`), always with the revision it
  read. `RevisionConflictError` (or a missing record) means another driver took the run over: this
  one stops and `start` answers the run as stored.
- `start` drives the run in the caller's flow. A failure of the store of the runs is thrown; the
  run is left with its lease and taken over later.
- `SagaHost` (on the lifecycle when the package is imported) makes the repository at bootstrap, so
  `leyyo run entity.schema` plans its collection, and runs the recovery from the ready stage to the
  drain: a round at start and one every `SagaSettings.intervalMs` (10 s) lists the `running` and
  `compensating` runs of the sagas defined in the process whose lease ran out (at most
  `batchSize`), claims each with a revision update, and drives it on. A round drives its runs one
  after the other.
- Steps run at least once and may run twice (a retry; a pod that died after the command and before
  the write; a step slower than the lease, taken over meanwhile), so commands are idempotent by
  `ctx.key`, and `leaseMs` is longer than any step's `timeoutMs`.

### 5.6 End events

The last write of a run carries one event (`events` of `Repo.update`, written to the outbox in the
same transaction): `{saga}.completed`, `{saga}.compensated` or `{saga}.failed`, the saga's FQN as a
topic key like an entity's (`entityNames.key`: `velo.sales.PlaceOrder` ->
`velo.sales.place-order.completed`, leyyo rule `nam.3.1`). Data: `{ saga, id, revision,
status, data, results, error?, compensationError? }`, keyed by the run's URN. The application's
`OutboxRelay` publishes them with the record events.

The `name` of `error` and `compensationError` (`SagaRunError`) is the FQN of the error's class
(`leyyo.core.ConflictError`, `velo.stock.OutOfStockError`), the name the error answers carry, so a
reader of the run or of its end event revives the class with `findByFqn` of `@leyyo/core`. A class
without an FQN keeps its class name (`TypeError`), and a thrown value that is not an error its
`typeof` (`string`). The warning of a retried step names the error the same way.

### 5.7 Why not Temporal (2026-11-18)

Temporal (and the like: Cadence, AWS Step Functions) keeps the state of long processes for us and
does waits of days, human approvals and signals, timers and branching flows well. It is not the
first driver because:

- it needs a Temporal cluster (or Temporal Cloud) next to every application that has a saga;
- the workflow code runs in Temporal's deterministic sandbox, where the call context (asl) and DI
  of `@leyyo/core` do not exist; only activities have them;
- the state lives outside the service's own database, so the end of a run cannot be written to the
  outbox in the transaction of its state.

Most sagas of the platform are a few commands that answer within seconds; the entity store and
the outbox the services have already cover them. A Temporal driver (`@leyyo/saga-temporal`) comes
when long-running processes are needed (flow-31); the step definitions (`run` / `compensate` as
commands) stay the same, the driver keeps the state and the recovery in Temporal instead.

### 5.8 Later

In the `flow` section of leyyo/common-mono `docs/todo.md`: replies from a queue, waiting for events, a timeout of a whole run, metrics, a way
for a person to retry or close a failed run, and the Temporal driver.
