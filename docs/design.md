# Design

## 1. The repository

flow-mono holds the flows of Leyyo (the user, 2026-11-25): state machines over the status of a
document first, then the flow engine (a process of steps with branches, waits and signals) on top
of them. It started from a draft of a state machine (zero dependencies, `.fork()`, JSON
import/export); what was kept and what changed is in section 2.

| Workspace            | Package               | What                                                                                                                                                                                       |
| -------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workspaces/fsm`     | `@leyyo/flow-fsm`     | the state machine; depends only on `@leyyo/core`                                                                                                                                           |
| `workspaces/saga`    | `@leyyo/flow-saga`    | sagas: steps as commands with compensations (section 5); moved from leyyo/saga-mono on 2026-11-25, where it was `@leyyo/saga`                                                              |
| `workspaces/entity`  | `@leyyo/flow-entity`  | a machine tied to the status field of an entity of `@leyyo/entity`, timed moves (section 3); the blueprint, task and table stores on the `@leyyo/entity` contract, which knows no database |
| `workspaces/base`    | `@leyyo/flow`         | what the flows share: the recovery host of their runs (`FlowHost`, `flowRecoveries`) and the delayer contract (`FlowDelayer`, `timerDelayer`); the sagas move onto it next (flow-22)       |
| `workspaces/types`   | `@leyyo/flow-types`   | the blueprint and the connector descriptor as plain JSON types, an `x-js-component` without dependencies that an editor reads too                                                          |
| `workspaces/engine`  | `@leyyo/flow-engine`  | the connector pool (built), the runner and the built-in logic nodes (section 4.1)                                                                                                          |
| `workspaces/records` | `@leyyo/flow-records` | the run store of the engine on the system records of `@leyyo/record` (section 4.10), since 2026-12-02                                                                                      |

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
- **Moves as a matrix.** `from -> to`, `true` or a rule naming functions of the pools. Event names for moves are optional (section 4.6). A state never moves to itself; a
  state without moves is final.
- **Names checked twice:** the types allow only names of the pools (`NoInfer`), and every machine
  (defined, extended or made of JSON) is checked at creation: a `DeveloperError`
  `leyyo.flow.fsm.invalid-machine` with the problem.
- **Extension** (`fork` of the draft) is `extend<Doc>()(spec)`: two calls, because a given type
  argument stops TypeScript from inferring the others; `false` removes a move.
- **JSON** is `toJSON()` / `stateMachines.fromJson(json, functions)`; the JSON from a database is
  checked as strictly as a spec. The JSON holds the states, the moves and the names of the guards,
  actions and hooks; the functions stay in code and are joined by name. JSON cannot carry code, and
  a stored machine can then only name functions the application ships: nothing read from a
  database is run as code, and a name without its function fails when the machine is made, not
  on the first move.
- **Errors:** `TransitionNotAllowedError` (no such move, also an unknown state read from a store)
  and `TransitionRefusedError` (the guard said no), both `ConflictError`s.
- No hooks of `@leyyo/core` yet (`prd.2.1` asks them of pooled packages); the machine's own hooks
  and functions are its extension points.

## 3. Timed moves (the user, 2026-11-25)

A state may say what happens when a document stays in it too long ("not approved in 3 days").
The delayed jobs of leyyo/delayed-mono carry it (its `docs/design.md` section 5,
`workspaces/entity/README.md`).

- **In `flow-fsm`, data only:** the spec gives `timeouts: { [state]: { after, to?, action?, trigger? } }`; the
  machine schedules nothing. `after` is an ISO 8601 duration (`P3D`, `PT4H`), or a function of the
  document for a time that depends on it (one day for a VIP, three for the others).
- **What a timeout does,** at least one of:
  - `to`: moves to a state, through that move's guard, hooks and action like any move (`expired`);
  - `action`: changes the document without moving (`doc.expired = true`), saved with the
    record's revision like a move;
  - `trigger`: starts a flow or sends an event after the record is saved (send an email, add a
    record elsewhere). A side effect never runs inside the move (section 2); it goes through the
    outbox of the save, so a move that is not saved sends nothing.
- **Scheduling is `flow-entity`'s:** when the record enters the state it schedules an
  `EntityDelayedJob` of `@leyyo/delayed-entity`, tied to the record with
  `recordTies.of(Entity, id, { field: 'status', values: [state] })`; the job of a state the record left is not cancelled: it is skipped when due. Right before the job runs the record is read past the cache; one that
  left the state is skipped (`record-moved-on`; also `record-changed`, `record-trashed`,
  `record-removed`), so a move by a person or by another pod at the same moment makes the timeout
  a no-op, not an error. `delayedJobs.hook({ finished })` hears the skip with its reason.
- **Once per entry:** a timeout fires once each time the document enters the state; entering it
  again schedules it again.
- The waits of the engine (`wait 3 hours`, `wait until ...`) and the deadlines of a saga run and of
  a waiting step (flow-28, flow-29) are delayed jobs tied to the run's record the same way, never a
  timer or a queue of flow-mono's own.

Built on 2026-11-25: the timeouts in `@leyyo/flow-fsm` (`timeouts` of a spec, `findTimeout`,
`fireTimeout`; `after` a function has no JSON form, `leyyo.flow.fsm.not-serializable`) and their
scheduling in `@leyyo/flow-entity` (section 3.1).

### 3.1 `@leyyo/flow-entity` (2026-11-25)

- `entityMachines.bind(machine, { entity, field, topic? })` gives an `EntityMachine`: `create`,
  `move`, `send`, `checkUpdate`. A machine name is bound once per process, since a timeout job finds
  its machine by name; every process that runs delayed jobs binds the machines.
- A move reads the record, runs the machine and writes only the fields its action changed (`_`
  fields are the store's), the new state, the revision read (or the caller's) and the moved event
  `{ id, from, to, event?, cause? }` under the machine's topic (`velo.rental.BikeState` gives
  `velo.rental.bike-state.moved`), in one write.
- A plain `update` of the state field is refused by `checkUpdate`, called from the repository's
  `beforeUpdate`; a write of the machine passes, known by an `AsyncLocalStorage` flag around it.
  The repository is the application's, so the call is one line of its own.
- A timeout is one delayed job per record and state (`flow-timeout:{machine}:{id}:{state}`; entering the state again replaces it), tied to the record with `recordTies` on the state field. It is scheduled before the move is written; if the write fails, the record keeps its current state's job, and the new one is skipped as moved on (found by the site session, 2026-11-26: one shared key per record lost the current timeout on a failed move). A
  record created in a state with a timeout gets its job after the insert.
- A timeout whose move's guard says no changes nothing and is logged.
- Records of an isolated entity (flow-67, 2026-11-26): the timeout's job carries the record's
  isolation values (from `repo.ref`), its tie names them, and the job moves the record inside
  `entityContext.runIn` of `@leyyo/entity` 2.0.41 (entity-562), since a job has no call of the
  tenant.

### 3.2 The machine of a field in the API documents (doc-137, 2026-11-27)

- `@IsState(machine | () => machine)` of `@leyyo/flow-fsm` is a validator of the field: the value
  must be one of the machine's states (the move is the machine's). A function gives a machine
  defined after the class, as a machine typed with its class is.
- Its named properties are read by `@leyyo/doc`: `json-schema` (`{ enum, 'x-leyyo': { stateMachine } }`)
  and `state-machine` (`{ name, definition }`, the machine's `toJSON()` without the name; a
  timeout whose `after` is a function is written without `after`, so a document never fails on it).
  Neither repository imports the other; `@leyyo/core`'s rule properties are the meeting point.
- A rule on the field, not `entityMachines.bind`: a binding is a runtime registry the documents
  would have to import, and it knows the entity class only, not the DTOs made from it.
  `stateMachines.findByField(cls, field)` reads the rule; `bind` refuses a field whose `@IsState`
  names another machine (`leyyo.flow.entity.other-machine`) and binds a field without it as before.

## 4. The flow engine (analysis of the draft, 2026-11-25)

A second draft describes a visual flow platform (Node-RED canvas, Camunda-like gates, BullMQ,
PostgreSQL, a front end, a `hub` SDK, a rule engine, i18n templates, export/import, ERP layers). The
split, decided by the user on 2026-11-25:

- **leyyo builds the engine as a library:** the blueprint (nodes, ports, edges) as types, the
  runner, the connector contract (`execute`, `listen`), the gates (if/switch, foreach, while with
  limits, retry, delay, merge `any`/`all`, wait for a signal), the error port, export/import with a
  preflight check. Front-end agnostic: no canvas. Driver agnostic: every store, index and timer is
  an attached part (section 4.1) given as a contract with an in-memory implementation; which
  database holds the flows and the runs is chosen and attached by the application.
- **The application builds what is drawn, what is stored where, and what is its business:** the
  editor, the attaching of the stores to its databases, an inbox of
  approvals, staging of changes waiting for approval, and business layers (sequences, a document
  vault, merging customers) belong to the application built on the engine, never to leyyo; the
  engine gives them the types, the descriptors and the hooks they need.
- **No new infrastructure; the areas that exist are used** (`prd.5.4`): queue-mono instead of
  BullMQ directly, entity-mono for the runs and the `hub` (its repositories, isolation and
  validation), delayed jobs of leyyo/delayed-mono for delays and waits (section 3), the filter operators of `pag` or
  rule-mono for conditions, i18n-mono and template-mono for `$ref` texts, the config of app-mono for
  `$config`, a history consumer the application attaches for the audit trail, `@leyyo/flow-saga` for compensations.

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
delay) describe themselves the same way, so an editor lists them like any connector. There is no
retry node: a step is tried again by the retry policy of its connector (`defaults.retry`).

State and time are attached too; the engine and its logic nodes never keep them themselves:

| Part         | Does                                                                                                    | Attached by default / in production                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| run store    | the record of a run: node outputs, gate counters, loop cursors, waiting signals, its lease and revision | memory / `@leyyo/flow-entity`                                                                                      |
| delayer      | `Delay`, the `timeoutMs` of a `Wait`, the timeouts and deadlines of the sagas                           | timers of this process (`timerDelayer` of `@leyyo/flow`) / delayed jobs (`delayedDelayer` of `@leyyo/flow-entity`) |
| signal index | the run waiting for a `correlationKey`                                                                  | a query of the run store                                                                                           |
| queue        | spreads steps over pods                                                                                 | in process / leyyo/queue-mono                                                                                      |

A run is one record: a node never gets a store of its own, it reads and writes its share through
the step's context (`ctx.state`), and the whole run is written once per step with its revision.
Stores per node would leave a run half written when a pod dies between two of them (a branch done
but its gate not counted). Connectors may use `ctx.state` too but stay stateless by default. The
sagas use the same run store (`@leyyo/flow`).

Built on 2026-11-26: `@leyyo/flow-types` (`BlueprintJson`, `ConnectorDescriptorJson`; types only,
the kinds as plain strings) and the connector pool of `@leyyo/flow-engine` (`flowConnectors.attach`,
`find`, `describe`, `execute`). The literals `ConnectorKindItems` and `PortKindItems` live in the
engine, so the types package has no run-time code (the user, 2026-11-26). Schemas come from
`schemaOf` of `@leyyo/doc` (a 2020-12 document, a `$ref` into its own `$defs`), values are checked
with `parseInput` of `@leyyo/core`; a JSON Schema given by hand checks nothing yet. The run store,
the delayer, the triggers' lifecycle and the runner come with flow-35.

The first runner, built on 2026-11-26 (`flowEngine.check`, `start`, `find`, `use`, `configure`):

- A run is one record (`FlowRun`) of the run store `main` (`flowRunStores`, section 4.11), written
  after every step with its revision: the outputs by node id, the queue of nodes to run, the visits
  per node and the step count. Secrets come from the attached reader at every step and are never
  kept.
- It starts at the nodes no edge enters (a trigger there answers with the input) and follows the
  edges of the port each connector answers; two edges from one port run both, one after the other.
- References are paths only (`{{node-1.email}}`, `{{$ctx.tenant}}`), no expressions (flow-43): a
  whole-string reference keeps the value's type, one inside a text is written out.
- A failed step (an error of the connector, or an input its DTO refuses) takes the `error` edge
  with `{ error: { name, message, node } }`; without one, and for a `DeveloperError` (a mistake of
  the setup), the run fails with the error.
- A run stops at `maxSteps` (1000) with `RunStepLimitError` (`prd.6.1`).
- Waits, recovery and retries, built on 2026-11-26: a step may answer a `wait` (a time, a signal
  with a correlation key, or both, and the port of each); the run keeps it in `waits` and goes on
  with its other branches, and is `waiting` when only waits are left. `signal(name, key, data)`
  finds the runs by the run store's `findWaiting`; `wake(runId)` is what the attached delayer calls
  at the time (timers of this process by default). A run is held by its process with a lease
  renewed on every step and while a step runs (4.8); `recover()` takes over the `running` runs
  whose lease ended (`findStale`).
  The blueprints are kept in an attached store, so a run woken or taken over finds its version.
  Secrets come from an attached reader at every step, never from the run. A step is tried again by
  its connector's `defaults.retry` through `@leyyo/util-retry`, in the process.
- Built since (2026-11-26): the recovery host (`FlowHost`), the run and blueprint stores on
  entities, the delayer on delayed jobs and the queue of runs; see below.

Logic nodes and node ports, built on 2026-11-26 (the user chose ports per node): a connector with
`dynamicPorts` lets each node give its own ports (`NodeJson.ports`: the branches of an `If`, the
cases of a `Switch`, the buttons of a task); the blueprint check refuses them elsewhere. A
step gets its node (`id`, its ports, its `state`, the node it came `from`, how many edges enter it)
and may answer `state` (kept in the run's `states`) and `isHeld` (no edge this time). `If`,
`Switch` and `Merge` are built-in connectors of the namespace `leyyo.flow.engine`, attached when the
package loads; a test reset keeps them. Conditions use the operators of `pag`. `Merge` `any`
stops the late branches, `Foreach`, `While`, `Delay` and `Wait` are built (2026-11-26).

What a half-filled `Merge` means (2026-12-24, audit engine-9): arrivals are kept per entering edge
(its place in the blueprint's `edges`, `QueueEntry.edge`), never as a number. `all` uses one arrival
of every edge per round and keeps the rest. When no step and no wait is left and one still holds
arrivals, the run fails with `MergeIncompleteError`. Releasing the merge instead was weighed and
left out: the branch that does not come may be the payment check that left by its `error` edge, and
the order would be packed; exclusive branches have `any`. `any` expects a late arrival only from the
edges that a queued or waiting node can still reach, so exclusive branches work in a loop too. What
a node kept on a branch that `any` stopped goes with the branch. Tests: flow-t308 to flow-t314.

Shared code goes into `@leyyo/flow` (the user, 2026-11-26), not into one package that the others
copy: the recovery host (`FlowHost`, one loop for every kind of run, `FlowSettings.intervalMs`),
`flowRecoveries` (each kind registers how it takes over its runs: the engine as
`leyyo.flow.engine`) and the delayer contract (`FlowDelayer.schedule(target, at)`, which wakes with
the time it was scheduled for, so a late or early clock loses nothing; `timerDelayer` for one
process). The sagas keep their own model and move their host and waits onto it next (flow-22);
the engine has not taken over the sagas' compensation.

Moved on 2026-11-26 (flow-22): the recovery of the sagas runs in `FlowHost` (`flowRecoveries`
registers `leyyo.flow.saga`; `SagaSettings.intervalMs` is gone, `FlowSettings.intervalMs` serves
both), and `SagaHost` only makes the repository of the runs at bootstrap. The sagas keep their own
model and tests; their waits and deadlines (flow-28, flow-29) will use the base's delayer.

Waits and deadlines of the sagas, built on 2026-11-26 (flow-28, flow-29): a step has `run` or
`waitFor: { event, key, timeoutMs? }`; a run that reaches it is `waiting` (no lease, its
`waitKey` filterable) until `sagas.signal(event, key, data)` claims it with its revision and goes
on, the data as the step's result. A saga's `timeoutMs` sets the run's `deadline`. The delayer of
`@leyyo/flow` wakes both (`sagas.wake(runId, at)`): a wait past its time undoes the steps before it
(`SagaWaitTimeoutError`), a run past its deadline undoes what it did (`SagaTimeoutError`; the
current step too when it was running). The driver checks the deadline before every step and every
retry, so a step that keeps failing stops at it; the recovery also wakes waiting runs whose time
passed.

Failed runs, built on 2026-11-26 (flow-30): `sagas.retryCompensation(id)` claims a `failed` run
with its revision and drives the compensation again from its step; `sagas.close(id, note)` sets
`closedAt` and `closeNote` and leaves it `failed`; both refuse other runs
(`SagaRunNotFailedError`). Every end is counted (`saga_runs_total`, `saga_run_duration_seconds`).

A queue of runs, built on 2026-11-26 (flow-35): `FlowQueue` of `@leyyo/flow` (`push(target)`); with
one attached (`flowEngine.use({ queue })`), starting, signalling, waking and recovering a run hand
it to the queue instead of driving it, with a lease without an owner, so a lost job is handed out
again by the recovery. The worker of the application calls `flowEngine.drive(runId)` on any pod,
which takes the lease and drives the run; a run another live process holds is left to it. A run is
driven by one pod at a time; its parallel branches run one after the other there.

Built on 2026-11-26 as well: the runs and the blueprints of the engine on entities
(`entityRunStore`, `entityBlueprintStore` of `@leyyo/flow-entity`; a run is one record with the
filterable `status`, `leaseUntil` and `signals`, written with the record's revision; the runs moved
onto the system record layer on 2026-12-02, section 4.10) and a delayer
on delayed jobs (`delayedDelayer(name, wake)`). A connector may check a node's inputs when a
blueprint is checked (`check`); the logic nodes do. A step slower than its connector's
`defaults.timeoutMs` fails with `StepTimeoutError` and is tried again by its retry. A failed run
drops its waits, so no signal or time brings it back (found by the site session).

Triggers and JSON Schemas, built on 2026-11-26 (flow-34): `flowEngine.activate(blueprint)` keeps a
flow whose start triggers listen from the ready stage (`FlowTriggerHost`) to the drain, each
`emit` starting a run; `deactivate(ref)` stops them. A JSON Schema given by hand is checked with Ajv
when the application installs it (an optional peer, the user, 2026-11-26).

The life of a blueprint on entities, built on 2026-11-26 (flow-37): `flowBlueprints` of
`@leyyo/flow-entity` keeps a version as `draft` (`saveDraft`, changed again and again), moves it to
`published` (`publish`: checked, then its triggers activated) and `archived` (`archive`: its
triggers deactivated, its running runs go on, `find` still reads it) with the machine
`leyyo.flow.entity.BlueprintLife` of `@leyyo/flow-fsm`; an archived version may be published
again. A draft saved over a published or archived version is `BlueprintPublishedError`. A version
the engine saves itself (`start` with a blueprint, `save` of `FlowBlueprintEntity`) is written as
`published`, since a flow defined in code never has a draft. The engine knows no status:
archiving stops the triggers, so no run starts by itself, but `flowEngine.start` with the version
still runs it (found by the site session, 2026-11-26; the application refuses it where it starts
runs by hand). A start or activation with other contents under a kept `fqn@version` is the
developer error `leyyo.flow.engine.changed-version`, in memory and on entities alike: a run read
again after a wait must find what it started with.

Fixed on 2026-11-26 after the site session's review: inputs of code and expressions are literal
(`literalInputs`), never filled with references, so no value of a run becomes program text; a
version is kept as first saved and other contents under it are refused (`changed-version`), the
store in memory like the one on entities; a wrong input of a built-in logic node is
`invalid-logic` with or without Ajv; the inbox and the answers ask one rule of who may answer
(`flowTasks.mayAnswer`, `handedOff` after `delegate`); a test reset stops listening triggers; a
waiting step has no port in a simulation's trace and a scenario is checked whole.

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

Built on 2026-11-26 (flow-38): the node `leyyo.flow.engine.FlowCall@1` with the modes `wait` and
`start`; the callee's run id is the step key of the call, so a retry or a takeover never starts a
second one; the caller saves its wait before the callee starts, so a callee that ends at once (or
on another pod through the queue) always finds it. The callee's outputs, by node id, are its
output. `flowEngine.checkCalls` refuses cycles and missing callees (`flowBlueprints.publish` of
`@leyyo/flow-entity` runs it); `maxCallDepth` (20) stops what a reference hides;
`flowEngine.cancel` and a failure cancel the runs a run waits for (the status `cancelled`, new).
Grown the same day (flow-38): a `FlowCall` that names a flow without its version (`velo.shop.Payment`)
runs the latest published version, read once when the callee starts and pinned for its run
(`BlueprintStore.findLatest`; the record store keeps the `fqn` and `version` of each record and
skips drafts and archived versions). A cycle is found by FQN, whatever the versions.
`flowExports.manifest(blueprints, { samples? })` carries the flows, every flow they call, their
connectors and the samples; `flowExports.preflight(manifest)` names what stops an import (a
connector not attached, a flow not valid, a callee neither carried nor kept, a version kept here
with other contents); `flowExports.import` keeps the flows. `flowBlueprints.export(refs, {
withSamples })` and `flowBlueprints.import(manifest)` of `@leyyo/flow-entity` do the same on
entities, importing as drafts with their samples (flow-41).

### 4.3 Human tasks (the user, 2026-11-25)

A human task is one kind of node, not a connector type per form: it waits like a node waiting for
a signal, and the signal comes from a person.

- **Form:** a JSON Schema derived from a DTO (section 4.1), with optional look hints (the order of
  the fields, a widget, the labels). leyyo gives the schema and checks the data; it draws nothing.
- **Buttons:** a list of actions (`approve`, `reject`, `ask-info`, `delegate`, ...). Every button is
  an output port of its own, so each one leads the flow somewhere else; two buttons going the same
  way are two edges to one node. A button may require fields of its own (a reason to reject) and
  ask for a confirmation.
- **At least two buttons** (the user, 2026-11-25): a task with one button is a notification, which
  is a connector (an email, a message), not a task. A task that collects data has two as well, one
  to send it and one for "I don't want to fill this in". A task with fewer is refused when the
  flow is published.
- **Fixed ports on every task:** `timeout` (the deadline passed and no automatic action was set),
  `cancelled` (the run or the task was cancelled) and `error`.
- **Remind me later** keeps the task waiting and moves its reminder with the delayer; it is no port
  unless the button asks for one (to tell a manager, say).
- **Every port is connected** or ends the flow on purpose; a free port stops the publishing, and so
  does an edge to a button that a new version removed.
- **Output of a port:** who pressed it, when, the form's data and the button's own fields; the next
  nodes read them (`node_X.data.reason`).
- **Assignment:** a user, a role, a group or an expression over `$ctx` and earlier outputs; a task
  is claimed, released and delegated; a rule may forbid the requester to approve (four eyes).
- **Several people on one task** (N of M, all, the first): the ports come from the result
  (`approved`, `rejected`, `timeout`), decided by a rule (one refusal is enough, a majority).
- **Deadlines:** a due date, reminders, escalation and an automatic action when it passes, through
  the delayer; on a business calendar when one is attached.
- **Completing:** `flowTasks.complete(taskId, action, data)` checks the caller's right and the data
  against the schema; completing twice is a `ConflictError`; who did what goes to the history.
- **Inbox:** "the tasks of this user" is a query of an attached task index; the application draws
  the inbox.

Built on 2026-11-26 (flow-39): the node `leyyo.flow.engine.Task@1` (its buttons are the node's
own ports, at least two, none named `default`, `error`, `timeout` or `cancelled`; refused by
`flowEngine.check` otherwise), `flowTasks` (`inbox`, `claim`, `release`, `delegate`, `complete`,
`cancel`) and the task stores (memory, `FlowTaskEntity` of `@leyyo/flow-entity`, whose
inbox is three queries of the open records: by user, role and group). A task's id is the step key
of its node's visit, so a step tried again opens it once. The run waits for the signal
`leyyo.flow.task` with the task id; `complete` ends the wait by the button's port, which the
engine's `engineHost.answer` takes (a signal has one port, a task many). `quorum` people pressing
the same button, or one pressing a `decisive` button, decide; `requester` never answers (four
eyes). `dueMs` is the deadline: the engine's wake takes `timeout`, and a hook of the waits
(`waitEnds`) expires the task; a run that fails or is cancelled cancels its open tasks the same
way. Grown the same day (flow-39): `remindMs` reminds the people of a task until its deadline
(`flowTasks.onRemind`), `flowTasks.snooze` moves the next reminder ("remind me later"),
`escalations` add assignees after their `afterMs` (`flowTasks.onEscalate`), all on a delayer
(`flowTasks.useDelayer`; timers by default, delayed jobs in production; the targets are
`task:{id}:remind` and `task:{id}:escalate:{n}`), and `flowEngine.checkPublishing` refuses a
button of a task that leads nowhere (`isEveryPortConnected` of a connector; `flowBlueprints.publish`
runs it). The rest grown the same day: `flowTasks.useCalendar(workdayCalendar({ startHour,
endHour, utcOffsetMinutes, holidays }))` counts deadlines, reminders, escalations and snoozes in
working time (the wait of a deadline is the wall-clock time to it), and every change of a task
adds an entry to its `log` (`opened`, `claimed`, `released`, `delegated`, `answered`, `snoozed`,
`reminded`, `escalated`, `done`, `expired`, `cancelled`, with the user and a detail), handed to
`flowTasks.onLogged` once written, for the application's history.

A calendar of its own (flow-413, 2026-12-28): a node may name one (`calendar: { name, revision? }`),
asked of `flowTasks.useCalendars` in the isolation of the run. The task keeps `{ name, revision,
isolation }`, so what counts its time later is a value of the task and never a calendar swapped per
request. The deadline, the first reminder and the escalations (`at`) are kept as moments; only the
next reminder and a snooze ask for the calendar again. A revision that is gone is an error, never
another calendar, as a deadline that moved silently is worse than one that fails visibly.

**Port kinds.** Every port has a kind, a literal like a log level; a user interface colours it by
its kind, so red means the same in every flow. leyyo carries the kind and draws nothing; a port may
give a colour hint, the kind decides by default.

| Kind       | Default colour | Ports                                                 |
| ---------- | -------------- | ----------------------------------------------------- |
| `positive` | green          | approve, payment received                             |
| `negative` | red            | reject, cancel                                        |
| `neutral`  | grey           | delegate, ask for information, `default`, `cancelled` |
| `warning`  | orange         | `timeout`, remind me later when it has a port         |
| `error`    | dark red       | `error`                                               |

A button without a kind is `neutral`. The kinds also count the runs that end badly (metrics) and
let a simulation try every negative port (section 4.4). Every node has at least one port besides
`error`.

### 4.4 Simulation (the user, 2026-11-25)

`flowEngine.simulate(blueprint, { input, samples, scenario })` runs a flow without its side
effects, to try it while it is built and to test it later.

- **Isolated:** a run store in memory; nothing is written, no queue and no real delayed job.
- **Samples per node:** a map from a node id to named samples; a sample gives an `output`, a `port`
  to leave by (`error`, `approve`), an `error` (its name and params), or a list consumed one per
  turn of a loop. A scenario picks a sample for each node ("vip approved", "email fails").
- **What runs for real:** a connector declares `sideEffects`; one with side effects (email, SMS,
  HTTP) never runs in a simulation, its output comes from the sample; pure nodes (transforms and
  logic) run. A node without a sample takes the `examples` of its output schema, else fails with
  a clear "no sample" error.
- **Virtual time:** delays, timeouts and deadlines pass at once; human tasks and signals are
  answered by samples (a button and its data).
- **Secrets** of `$config` are never resolved; placeholders stand in their place.
- **Trace:** every step with its input (templates resolved), its output, the port taken and the
  state change; the nodes never reached; samples that do not fit their schema.
- **Samples are kept with the draft** of the flow; an export takes them only when asked, cleaned of
  personal data like the rest.
- **A test:** the same samples give the same trace, so a scenario's trace is asserted in CI; the
  port kinds can make scenarios on their own (every negative port once).
- **Called flows** answer from a sample, or are simulated with their own samples when asked.

Built on 2026-11-26 (flow-41): `flowEngine.simulate(blueprint, { input, ctx, settings, samples,
scenario, maxSteps })` drives a run of its own in a store in memory (the engine's stores, queue and
delayer are never touched). A node with a sample never runs: the sample gives its output and port,
or its error; a list answers one visit each, its last one kept. A node with side effects and no
sample takes the first `examples` of its connector's output schema, else fails with
`leyyo.flow.engine.no-sample`. Pure nodes run for real with `<secret:KEY>` in place of each secret;
a wait with a time passes at once by its time port, a wait for a signal without a sample ends the
simulation `waiting`. The answer lists the steps (inputs filled, port, output or error, sampled or
not), the outputs, the unreached nodes and the problems (a sample off its output schema or with a
port the node lacks, a side effect without a sample, an unanswered wait). Grown the same day
(flow-41): `flowEngine.scenarios(blueprint, samples)` makes one scenario per sample that leaves by
a negative or error port, or fails; a `FlowCall` without a sample runs its callee's simulation
with the callee's own samples (`callees`, kept in the trace as `callee`); a step that changes its
node's state shows it (`state`); `flowBlueprints.saveSamples` of `@leyyo/flow-entity` keeps the
samples with a version, and `flowBlueprints.export(refs, { withSamples })` takes them into the
manifest (flow-38).

### 4.5 Transforming values (the user, 2026-11-25)

A ladder, from the simplest; most flows need the first two. A switch chooses a port by a value
(routing, among the logic nodes); these choose a value (transforming).

1. **Lookup:** a key-to-value table with a default (a country to a tax rate). The table lives in
   the node, or is a named, versioned resource (`velo.tax.Rates@2`) that several flows use and that
   changes without touching them.
2. **Decision table:** when a map is not enough. Rows with conditions on several inputs and one or
   more outputs; the hit policy is first, unique (more than one match is an error) or all. The
   conditions use the filter operators of `pag` (`eq`, `in`, `between`, `starts`, ...), the
   language of the rule editor too. A table is data: checked by a schema, tried by a simulation,
   versioned.
3. **Expression:** a safe expression language without `eval` to combine and compute fields:
   JSONata (the user, 2026-11-26), in `@leyyo/flow-expression` (built 2026-11-26): the node
   `leyyo.flow.expression.Expression@1` over its `values`, checked when the flow is checked, at
   most 4000 characters, compiled once; `ExpressionFailedError` (422) when it fails on its values.
4. **Code:** a function the developer writes is a transform connector (`sideEffects: false`, its
   input and output from DTOs), kept in the repository, reviewed and tested, and listed by an
   editor like any node. Code typed into a blueprint and kept in a database would be remote code
   execution: whoever reaches the editor runs code on the server, reaches other tenants and the
   secrets, and can block a pod with a loop; `node:vm` is no security boundary. An optional package,
   `@leyyo/flow-code`, off by default, may run such code truly isolated (QuickJS in WebAssembly, with
   time and memory limits, no network or files, input in and output out), switched on by the
   application and limited to a permission (the user, 2026-11-25). Built on 2026-11-26 (flow-44):
   `flowCode.enable({ timeoutMs, memoryBytes })` (100 ms and 16 MiB by default) attaches the node
   `leyyo.flow.code.Code@1`; a fresh QuickJS runtime per run, the code as the body of a function
   of `input`, its return value out as JSON; `CodeLimitError` (time, memory, stack) and
   `CodeFailedError`. `flowCode.permission` (`leyyo.flow.code.write`) names the permission the
   application checks where blueprints are saved.

Built on 2026-11-26 (flow-42): the transform nodes `Lookup` (a key to `{ value }`, else its
`default`, else the port `missing`) and `DecisionTable` (columns of input values, rows of cells
with the operators of `pag` or `-` for any value, `then` outputs; the hit policies `first`,
`unique`, which fails the run as `leyyo.flow.engine.ambiguous-table` when two rows hold, and
`all`, which answers `{ results }`; the port `no-match`). A table lives in the node or is named
(`velo.tax.Rates@2`) and read from the table store `main` the application attaches
(`flowTableStores`, section 4.11). `flowEngine.check` refuses a table without columns, an unknown hit
policy, a row on a missing column or an unknown operator. `FlowTableEntity` of `@leyyo/flow-entity`
keeps the named tables on entities (flow-42, 2026-11-26): `save(ref, table)` with the version in
the name, a kept version never changing (`leyyo.flow.entity.changed-table`).

A decision tells why (flow-412, 2026-12-28): `explainAs` names one more field of the output, with the
table's name and version, the hit policy and the rows used (`index`, and `id` when the row has one).
It is part of the output, so the run keeps it, a simulation shows it and a later node writes it to a
record. The name is the author's, as any fixed one could be an output of a table already.

### 4.6 Names (the user, 2026-11-25)

Names are optional wherever a person would otherwise have to invent one; a missing name is made
from its kind and a counter of its container: `node-1`, `node-2` in a blueprint, `flow-1` in a
blueprint store, `event-1` in a machine. A made name is kept with the definition, never renumbered
and never given again after its thing is deleted, since edges, samples, runs and calls refer to
it; a person may rename it once in a draft, and a published version keeps its names.

Built on 2026-11-26 for blueprints: `blueprintIds` of `@leyyo/flow-engine` makes `node-{n}` and
`edge-{n}`, the counters kept in `BlueprintJson.counters`. Port kinds are counted by the metrics of
the engine (`flow_steps_total{port_kind}`, flow-40).

The moves of `flow-fsm` may have optional event names (`approve: { draft: 'active', review:
'published' }`, then `send('approve')`), added beside the matrix without changing it; a move
without one is reached by its target state as today. Built on 2026-11-25 in `@leyyo/flow-fsm`: `send({ event,
from, doc, payload })`, `listEvents(from)`, `EventNotAllowedError`; every event names a move of the
matrix, so it keeps the move's guard and functions; extensions merge events and remove a move with
`false`; the JSON carries them.

### 4.7 The inbox of a run (review 11b-16, 2026-12-02)

A run with more than one live branch is written by its driver after every step, while a signal, a
wait's time, a task's answer or the end of a called run may come for another branch at the same
moment. Before, such an arrival ended its waits with a write of the revision it had read; when the
driver wrote first, the arrival got `RunChangedError` and dropped it: the run waited forever and
the caller saw success (two parallel waits of the same duration were enough). Writing the arrival
again on top of a run that is driven would run a step twice instead.

So every arrival goes through the run's inbox (`FlowRun.inbox`, entries of `InboxEntry` with an id):

- A **waiting** run takes the entry at once, in the one write that ends its waits and makes it
  `running` again; another write first means reading the run again.
- A **running** run (driven here, on another pod, handed to the queue, or held by a process that
  died) gets the entry added to its inbox, a write of its revision; the arrival writes nothing
  else. The driver takes the inbox before it lets the run go: when its queue is empty, it ends the
  waits the entries match in one write, under the run's revision, and goes on with them. The
  recovery of a dead driver takes it the same way.
- A driver whose write meets a run that differs only by added inbox entries writes its step again
  on top of them (with their entries); any other change still means another process took the run.
  A driver that would let the run wait or end reads it again instead and takes the new entries
  first, so no entry stays in a run that waits.
- Each entry is taken once: it leaves the inbox in the same write as its effect. An entry that
  matches no wait any more (its wait ended by an earlier entry, or by a cancelled branch) is
  dropped; a time that ends no wait and a signal for a waiting run that waits for none of it are
  not written at all. A signal for a running run is kept even before its wait is written (a task
  answered between its creation and the step's write).
- The end of a called run carries its outputs, or its error: the caller's node goes on by `error`,
  or the caller fails when the node has no `error` edge, decided when the entry is taken.
- A queue's job (`drive(runId)`) whose lease write meets a grown inbox reads the run again, up to
  five times; after that it hands the run to the queue again itself.

The memory stores of runs and tasks now compare and write without a pause between, so two
concurrent updates of one revision never both pass (they did, which hid races in tests).

### 4.8 Take-overs, leases and step timeouts (review 11b-17 to 11b-19, 2026-12-02, flow-228)

Decided by the user on 2026-12-02. Three gaps of the same review let a step run without bound:

- **A take-over cap (11b-17).** `recover()` took over a stale run with no count, so a step that
  kills its process was taken over again and again. A run now counts its take-overs
  (`FlowRun.takeOvers`); a take-over from a driver that died adds one, and a step written ends the
  count (it is dropped with the lease, so each step has its own count and `maxSteps` bounds the
  whole). Past `maxTakeOvers` (3) the recovery fails the run with `RunTakeOverLimitError`, at the
  node at the head of its queue, instead of taking it over. A run handed to the queue whose job was
  lost adds nothing: no driver died on it.
- **A lease heartbeat (11b-18).** The lease was renewed only in each step's write, so a step
  longer than `leaseMs` was taken over while it ran and ran twice. While a step runs, its driver
  renews the lease every third of `leaseMs` (`LeaseHeartbeat`), a write of the run's revision that
  keeps entries added to its inbox meanwhile; the step's write is based on the run as the last
  beat wrote it, and the beat stops when the step ends. A beat that meets another write stops: the
  run was taken over, and the step's write finds it out as before.
- **A queue backlog.** A run handed to the queue had a lease of `leaseMs` without an owner, so a
  job late in a backlog longer than that was taken as lost and the run handed again. The hand-off
  lease is now `handOffMs` (900000), far longer than `leaseMs`; a queue that loses jobs gets them
  back later. The engine cannot tell a late job from a lost one, so the window is the trade-off.
- **A default step timeout (11b-19).** `stepRunner` limited a step only when its connector set
  `defaults.timeoutMs`, so a step that never answered held its driver and the queue's job for good.
  The engine's `stepTimeoutMs` (60000) applies when the connector gives none; the step fails with
  `StepTimeoutError` and is tried again by its retry like any timeout. Its work may still finish,
  so connectors stay idempotent by the step key.

The three settings are options of `flowEngine.configure(...)` and keys of `FlowEngineConfig`
(`FLOW_ENGINE_MAX_TAKE_OVERS`, `FLOW_ENGINE_STEP_TIMEOUT_MS`, `FLOW_ENGINE_HAND_OFF_MS`); a key that
is set wins over `configure`, read when it is used. Tests: flow-t229 to flow-t233.

Added on 2026-12-24 (audit engine-18), **the drain**. `FlowEngineHost` drains after the triggers and
before `FlowHost`: the engine begins no step any more, waits for the running ones within the hook's
budget less a margin, and lets every run go between two steps (no owner, `leaseUntil` at the epoch,
so no pod's clock matters). Since a run without an owner is no dead driver's, `recover` counts no
take-over; its count so far stays. With a queue the run is pushed again too; a job that still
reaches the stopping pod only gives the run back to the recovery, never to the queue, or the pod's
own worker would take it round and round. A step that outlasts the budget keeps its lease:
releasing it would let another pod run the step beside it. Tests: flow-t315 to flow-t319, flow-t325.

Added on 2026-12-24 (audit engine-1, engine-3, engine-4), **the lost ends of waits**. The timer of a
wait, the task and the called run live outside the run's record, so a process that stops between two
writes left a run waiting for ever. The run's record is the one truth now:

- `recover` reads the waiting runs that are due (`RunStore.findDue`, by `runWaits.dueAt`: the earliest
  `until` or `checkAt`) after the stale ones. A delayer that fails is only logged.
- A wait for a task or a called run carries `checkAt` (one minute after it began, then doubling up to
  an hour). The part that made it answers whether its thing ended (`WaitHooks.missed`), and catches
  up the timers of an open task. Polling with a growing distance, rather than an outbox between the
  stores, because the task store and the run store may be different databases.
- A call is written in the run with its step (`FlowRun.calls`) and started after that write; the
  callee's id is the step key, so a second start finds the first.
- An entry of a time closes the task first, by compare-and-set, then asks whether it was answered: read
  the other way round, an approval between the two lost to its deadline. Tests: flow-t350, flow-t369
  to flow-t378, flow-t403.
- The waiting runs an old version wrote have no `dueMs`; each process looks for them every ten minutes,
  not once, since old pods still park runs during a rolling deploy. Tests: flow-t378, flow-t405.

**Early signals** (audit engine-2). A signal nobody waits for is kept in the run store under its name,
key and tenant, then the waits are read a second time; a run reads the kept ones after its wait is
written and before it waits. So whichever comes second sees the other, and dropping the record
decides who took it. The run store keeps them, not the inbox of a run, since a wait's key may be known
only when its node runs. A signal is compared with the start of the run without a margin for the
clocks: a payment of an earlier order must never end the wait of a later one. Tests: flow-t388 to
flow-t393.

A step past its limit is waited for before its next try, a lost lease aborts the step's signal, and an
output the store refuses fails the step instead of the drive (audit engine-8, engine-17). A step whose
lease is lost is not tried again: the tries that are left belong to the new owner. A drive that ends
takes only itself out of the drives the stop waits for. Tests: flow-t343 to flow-t355, flow-t402,
flow-t404.

Two fields of a driven run are written by others: its inbox, and the count of the runs called below it.
A write that takes over the revision of a later stored run (a beat of the lease) meets no conflict, so
it is built with `runInbox.onto`, which takes both over; before, a renewed lease set the count back and
`maxCalledRuns` did not hold. Tests: flow-t360, flow-t408, flow-t409.

### 4.9 The tenant of a run (review 11b-41, 2026-12-02)

Changed on 2026-12-24 (audit engine-6, entity-6, saga-5), against two decisions below: a signal of a call
**with** isolation values moves only the runs of the same values (a webhook without a tenant still
reaches them all), and a person's call **without** them lists and answers only the tasks without a
tenant, no longer every task. A run without a tenant never runs in the tenant of the call that moves it.

A run goes on outside the call that started it: a wake, a signal, a take-over by `recover`, a
queue's job. No such call carries the tenant, so a step that wrote an isolated record either failed
(no isolation value) or wrote in the tenant of whatever process went on with it; a human task given
to a role was open to the same role of every tenant.

- `FlowEngineParts.isolation` (`FlowIsolation`: `capture()`, `runIn(values, work)`) keeps the
  isolation values of the starting call in the run (`FlowRun.isolation`, missing for none) and runs
  every step in them (`runIsolation`, around the connector's work). A called run (`FlowCall`)
  starts inside its caller's step, so it keeps the caller's tenant. A run without isolation values
  is never put into one. The engine does not know `@leyyo/entity`; `entityRunIsolation` of
  `@leyyo/flow-entity` answers it from `entityContext` (the isolation names of the repositories of
  the process, read in the call; `runIn` of `entityContext`).
- Only the isolation values are kept, never the caller's identity or permissions: a run going on
  later never acts as that user.
- The task store of `FlowTaskEntity` keeps the run's isolation with each task (`isolation`, and `isolationKey`, the
  names sorted, `name=value` joined with `;`). The inbox lists only the tasks of the caller's
  isolation and `find` answers no task of another one, so `flowTasks.complete` of another tenant is
  `TaskNotFoundError`. A call without isolation values (an application without tenants, the system,
  an escalation job) lists and finds them all, also the tasks written before the key existed.
- Reads and moves by id take the run's isolation (2026-12-02): `find`, `cancel`, `wake` and
  `drive` of a call with isolation values answer a run of other values (another tenant, or none) as
  missing, and never move it (`runIsolation.isOwn`); a call without them (a job, a timer, the
  system) reaches any run. The check is the engine's, not the store's, so every run store has it
  and the engine's own reads (a signal's delivery, the recovery) are untouched. Scans stay across
  tenants: a signal of a call without a tenant reaches the waiting runs of every tenant (a webhook of a payment provider names
  no tenant) and runs each in its own.
- The run records are not isolated by the store (system records since 2026-12-02, section 4.10;
  before, plain entities without `isolation: [...]` of `@Entity`): the recovery and the signal scan
  run across tenants, and an isolated entity would need `across()` for every one of them. Blueprints and named tables are definitions, shared by every tenant on purpose (a published
  version never changes), so they are not isolated. Tests: flow-t234 to flow-t239.

### 4.10 Runs on the system record layer (entity-681, 2026-12-02)

`@leyyo/flow-records` (2.0.0, experimental) keeps the engine's runs on the system records of
`@leyyo/record`, as `@leyyo/scheduler-records`, `@leyyo/webhook-records` and
`@leyyo/delayed-records` keep theirs: `FlowRunRecords` (section 4.11), on every record store, without
the meanings of an entity (no cache, events, outbox, history, trash, isolation). It replaces
`entityRunStore` and `FlowRunRecord` of `@leyyo/flow-entity`, removed the same day. Its README has
the mapping of every `RunStore` method.

- **What moved, what stayed.** flow-mono had no SQL or document store packages of its own: the
  runs, blueprints, tasks and tables were entities of `@leyyo/flow-entity`, and the saga runs an
  entity of `@leyyo/flow-saga`. Only the engine's runs moved. They are system records: written by
  the engine alone, once per step, read by id, by a signal and by the recovery, never shown or
  edited as records. The blueprints (drafted, published and archived by people, `flowBlueprints`),
  the human tasks (an inbox per person with pages and rights, `FlowTaskEntity`) and the named
  tables (edited by people) are data of the application and stay entities; their collections keep
  their names (`flow_blueprints`, `flow_tasks`, `flow_tables`).
- **The saga runs stay entities.** Their last write carries the end event to the outbox in the
  same transaction (section 5.6), which the record layer has on purpose not; `sagas.runs` is a
  repository the application lists and closes failed runs with (`closedAt`, `closeNote`); and
  `leyyo run entity.schema` makes their collection. Moving them would part the end event from the
  run (two writes that can split) or need the layer to write into the outbox. So `saga_runs` and
  `saga_runs_replies` keep their names until the layer has a transactional outbox, or the user
  decides otherwise (todo entity-681 of leyyo/common-mono).
- **Names.** The namespace `flow`: `leyyo_flow_runs` and `leyyo_flow_run_signals` (the prefix
  `RECORD_TABLE_PREFIX`). The old collection was unprefixed (`flow_runs`).
- **A run's record** is the `FlowRun` in JSON, with its own `revision` (the engine's counter) and
  `leaseMs` (the end of its lease in milliseconds, for the index `stale` on `status, leaseMs`). A
  write reads the record, checks that its `revision` is the run's and writes at the record's
  revision (compare-and-set); a write that met another write of the database (not of the run) is
  tried again while the counter stays. A second insert of an id is `RunChangedError`: another start
  of it came first (a `FlowCall` tried again on two pods).
- **Signals** are a collection of their own, as the references of delayed jobs are: the record
  layer indexes no list field on every database (the record store's `signals` was an `includes`
  filter on a list). A signal is written before the run, so a signal never misses a run that waits
  for it; one whose run moved on is skipped by `findWaiting` (the run is read and its waits
  checked), and the signals of a run are removed when it ends (also by `findWaiting` when it finds
  an ended run). A signal left by a run that moved on stays until the run ends: it costs a read, not
  a wrong answer.
- **Tenants.** The run's isolation values ride in the record as they are; the check of a read by id
  is the engine's (section 4.9), so flow-t238 and flow-t239 hold on the records as they did on the
  entities.
- **Leases (lock-2).** The lease of a run (`owner`, `leaseUntil`) stays in the run's own record and
  is not moved onto `@leyyo/lock`, as delayed decided for its claims: taking a run, the heartbeat
  of its lease (section 4.8), the step's write, the take-over of `recover`, the hand-off to the
  queue and the cancel are each one write of that record at the revision read, so the revision is
  the fence. A lock of `@leyyo/lock` would be a second record per run: every step would need two
  writes that can part (a lock without its run's step, a step written without the lock), and its
  fence would guard nothing the revision does not already. The saga runs' lease (section 5.5) is the
  same: in the run, fenced by `_revision`. What stays different from `@leyyo/lock` is the clock:
  leases are written and judged by the pods' clocks (`Date.now()`), with `leaseMs` (60 s) as the
  margin for skew; the store's clock (`now()` of the record layer) would need a `now?()` of
  `RunStore` and the engine taking its lease times from it, as `DelayedStore.now?()` did, and is
  left until a skew is seen.
- **Races of the database,** as scheduler-records found them: two pods creating the schema at once
  on PostgreSQL (flow-t250), and an insert that MySQL stops as a deadlock. The record layer retries
  both itself since todo entity-711 of leyyo/common-mono (2026-12-02); the store reads the record
  store's collection nowhere.
- **Loops over a set that changes page by a keyset, never by an offset** (record-60, 2026-12-23;
  decided by proposal, by the session that works the todo, not by the user yet). An offset counts
  from the start of the set: a record that leaves an earlier page while the loop reads (a lease
  renewed, a run taken over or ended by another pod) pulls every later record forward by one, and
  the loop steps over one. For `findStale` that was a dead run left until the next recovery; for
  `findWaiting` and the saga's `signal` a waiting run that never got its signal; for the inbox a
  task missing from one answer. Each of the three loops now goes on after the last record it read:
  - `RecordsRunStore._all` (`findStale` by `leaseMs`, `findWaiting` and the signals of a run by
    `runId`): `find` of the record layer with `after`, the place of the last record of the page
    (`storeMatcher.position(last, orderBy)`: its order value, then its key), which is the exact
    keyset "(a > x) OR (a = x AND key > k)", written by the layer in the statement of the SQL
    stores and read past by its base on the document stores. One query of 500 a page, no offset
    anywhere; a record that leaves an earlier page moves nothing (flow-t287, flow-t288), however
    many records share one order value (flow-t289: 1600 runs of one lease time, 501 of them
    removed between two pages, each found once). A record whose order value was raised meanwhile
    may come again behind the place and is kept once, by its key. No index changed; the range of
    `@leyyo/record` in `@leyyo/flow-records` is `^0.1.17`, the version that has `after`.
    For some hours of 2026-12-23, before the layer had `after`, the loop asked `order >= last`,
    dropped the keys it had seen and grew the page, with an offset inside one value past the
    layer's biggest read (1000), where more than 500 records leaving at once could still hide
    one; that code is gone.
  - `SagaWaits._list` and `EntityTaskStore._all` (entities): the id is a field, so the keyset is
    exact: `orderBy id` and the page after the last id (flow-t291, flow-t290). Before, these
    lists had no order at all, so their offset pages were not even stable. First written as an
    explicit `id > last` condition, each page with a count query, because the range of
    `@leyyo/entity` started at 2.0.106; later on 2026-12-23 (todo record-60 of
    leyyo/common-mono; decided by proposal, by the session that works the todo, not by the user
    yet) the range of `@leyyo/flow-entity` and `@leyyo/flow-saga` was raised to `^2.0.127`, the
    version that has them, and the loops use `pageToken` of `Repo.list` (the same keyset) with
    `shouldCount: false`: one query a page, `more` and the token end the loop.
- **Moving from 0.x.** The runs of `flow_runs` are not carried over by themselves, and no table is
  ever dropped by the package: a service with runs that have not ended copies them once (the run
  is the field `run` of the old record, its revision `_revision`; `insert` keeps the id, so a
  second run of the script adds nothing), then drops `flow_runs` by hand; the README of
  `@leyyo/flow-records` has the steps and a script. Without the copy, the old runs never go on.

Tests: the shared suite of a run store (flow-t243 to flow-t247) on the engine's memory store, and
on the records on the memory record store, PostgreSQL, MySQL, MongoDB and Couchbase, with the
schema race (flow-t250); flow-t248, flow-t249 and the engine on the records (flow-t251) on memory;
flow-t116, flow-t236, flow-t237 and flow-t239 of `@leyyo/flow-entity` run on the records store.

### 4.11 The stores by name (flow-269, 2026-12-11)

The engine attaches its stores as every leyyo area does (`docs/stores.md` of leyyo/common-mono).
The user decided on 2026-12-11: one registry per kind of store.

- **Four registries.** `flowRunStores`, `flowBlueprintStores`, `flowTaskStores` and
  `flowTableStores` of `@leyyo/flow-engine`, each `FlowStoreRegistry`: `attach(name, store)`,
  `attachMemory(name?, { memory: { reason } })`, `get(name?)`, `find(name?)`, `main` by default.
  The engine, `flowTasks`, the `Task` node and the table nodes read `main`. Not `flowTasks.attach`:
  `flowTasks.find(id)` answers a task, so the registry of the tasks is its own object, and the
  runs and blueprints, both of `flowEngine`, need one each anyway.
- **Setups.** `FlowRunRecords` of `@leyyo/flow-records`, `FlowBlueprintEntity`, `FlowTaskEntity`
  and `FlowTableEntity` of `@leyyo/flow-entity`: `create(name = 'main')`, `configure(options)`
  once, `attach()`. The factories (`recordsRunStore`, `entityBlueprintStore`, `entityTaskStore`,
  `entityTableStore`, `memoryRunStore`, `memoryBlueprintStore`, `memoryTaskStore`) left the
  exports, and `flowEngine.use({ runs, blueprints, tables })`, `flowTasks.use(store)` and
  `flowBlueprints.configure(storage)` went in the same change (no deprecation before npm).
  `flowBlueprints` keeps its versions where the blueprint store `main` of `FlowBlueprintEntity`
  keeps them.
- **Memory.** Without an attached `main`, the first call that needs it makes a memory one: a
  developer warning in `development` and `test`, `leyyo.flow.engine.memory-refused` elsewhere
  without a reason (`FLOW_RUNS_MEMORY_REASON`, `FLOW_BLUEPRINTS_MEMORY_REASON`,
  `FLOW_TASKS_MEMORY_REASON`, `FLOW_TABLES_MEMORY_REASON`). `FlowEngineHost` checks the memory
  stores attached before the start and opens the run store `main` when one is attached;
  `recover` makes no store, so a service that imports the engine and runs no flow never meets the
  refusal. A process that never starts `FlowEngineHost` has no start to fail at, so there the
  first call that asks a registry for its `main` (`get()`, the engine's one way to a store) checks
  it (the user, 2026-12-23): refused, the call fails and a `main` it would have made is not kept;
  allowed, the line `leyyo.flow.engine.memory.exception` is logged then (now with a `hint`). Each
  store is checked and logged once, whichever path comes first; a later call costs one flag beside
  the lookup `get` does anyway. A call before the config stage is not checked yet (the variable
  cannot be read there); the start or the next call is. `find()` checks nothing, as it makes
  nothing. An empty option no longer hides the variable (before, `memory: { reason: '' }` was
  refused although `FLOW_<KIND>_MEMORY_REASON` was set). The memory table store (`MemoryTableStore`) is filled with `save(ref, table)`; before,
  no table store meant no named table at all.
- **A run store attached after `FlowEngineHost.open`** (record-39, built 2026-12-23). The host is
  the only place a run store is opened (the engine never opens one at a call), and it opened the
  `main` attached by its ready hook and nothing else: a `main` attached inside a ready hook that
  runs after it, or while the application runs, was neither opened nor reported, so a records
  store never made or checked its collections and its first run met them as they were. Now the
  registry of the runs tells the host of a `main` as it is attached (`createAttachWatch` of
  `@leyyo/core`, kept by `runStoreOpening`), and the host opens it the same way, once per store.
  `openLate` (`verify`) waits for an opening begun inside the start and stops the start on its
  error, as `open` does; after the start the error is logged (`a run store attached after the
start failed to open`) and never thrown into the caller of `attach()`, and the next call of the
  engine tries again. The shutdown ends the watch. Unchanged: a memory `main` attached after the start was
  checked at its attach already (prd.12); the blueprint, task and table stores have no `open`;
  a store of another name is opened by nobody, early or late; once a first call made the memory
  `main`, a `main` attached later is refused (`leyyo.flow.engine.name-taken`). The records store goes through the record
  store of its name and keeps no connection of its own (flow-t297 to flow-t299).
- **The gate of a late run store** (record-39, 2026-12-24; decided by proposal (2026-12-24)).
  The calls of the engine that reach the run store first (`start`, `signal`, `recover`, `drive`,
  `find`, and the delivery behind `wake`, `cancel` and the answer of a task) wait for the opening
  of a `main` attached late while it runs, inside the start or after it: before, a call in the
  same turn as the attach wrote its run before a records store had made its collections. The
  gate is `runStoreOpening.gate`: `undefined` unless a late store is not open yet, so a call on an
  open store reads one field and gives no turn back (flow-t302 holds it: the store is reached
  before the call returns its promise). The engine has no bench; nothing was measured (flow-t300).
  _A late opening that failed_ is logged by the host (or stops the start) and, changed the same day
  (decided by proposal (2026-12-24)), fails the calls that waited with its error (503 when the
  database is unavailable). Before, they went on and met a store that was not open: a run could be
  written before its collections were checked, and nothing opened the store until the next start.
  The next call opens it again, once for the calls of one moment; the engine still opens no other
  store, and nothing once the application stopped (flow-t301, flow-t303, on the records store
  flow-t304). The opening the host's own hook awaits (`open`,
  a `main` attached before it) is not gated: the lifecycle waits for it before the application
  is ready.
  Siblings, checked the same day: the blueprint, task and table stores have no `open`
  (`BlueprintStore`, `TaskStore`, `TableStore`), and no records-backed one exists: beside memory
  they are the entities of `@leyyo/flow-entity` (and the saga's runs, `SagaRunEntity`), whose
  collections the schema host of `@leyyo/entity` makes, with its own late pass. Nothing to gate
  there; a records-backed store of one of the three would be the same gap and takes the same
  watch.
- **What `use` keeps.** `flowEngine.use({ delayer, queue, secrets, isolation })`: the parts that
  are not stores. They are one of each per process, have no name, no backend setup and no state of
  their own, so a registry would add names nobody chooses; one call of the parts the engine runs
  with is the smallest API that stays clear. `flowTasks.useDelayer` and `useCalendar` stay too.
- **The saga** (flow-270, 2026-12-11): `SagaRunEntity.create().configure({ store, collection,
outboxCollection }).attach()` of `@leyyo/flow-saga` replaced `sagas.configure(...)`. The runs
  are entity records (one repository per class), so the sagas keep one store, `main`; another
  name is refused. No memory store of its own: the record store it names carries the memory
  check.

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

| Package            | Holds                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@leyyo/flow-saga` | `sagas.define`, the driver, the run entity `SagaRun`, `SagaSettings`, `SagaHost` (the repository at bootstrap) and its recovery, run by `FlowHost` of `@leyyo/flow` |

### 5.3 Decisions (the user, 2026-11-18)

- **Orchestration, not choreography.** A saga definition lists its steps in order; the driver
  runs them. Each step sends a command through `cqrsCommands.send` of `@leyyo/cqrs`, so a step is
  handled in the process or routed to the service that owns it, with the validation, the log line,
  the metrics and the span of the bus. A step may have a compensating command. The order of the
  steps and how far a run got are kept in one place, its run record, so a failure knows exactly
  which steps to undo and a run left by a pod that died is taken over from that record. With
  choreography (each service reacting to the events of the others) that state is spread over the
  services, and no one place can tell what to undo.
- **Compensation in reverse order.** On a failure the completed steps are undone from the last one
  back, each with its compensating command; a step without one is skipped. A later step may build on
  the earlier ones (its command and its compensation read their `results`), so what depends on a
  step is undone before that step, as in the saga pattern.
- **The state is an entity record.** Every run is a record of `leyyo.flow.saga.SagaRun` in the
  application's record store, written after every step (and before every try) with its revision.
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
  the run store (`SagaRunEntity`) and the end events.

### 5.4 The run record

`leyyo.flow.saga.SagaRun` (`softDelete: false`, ids given by the driver), collection `saga_runs` of the
store `main` unless `sagas.configure` says otherwise. It stays an entity, not a system record of
`@leyyo/record`, because of its end event in the outbox (section 4.10):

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
| `isolation`           | the isolation values (the tenant) of the call that started it; missing for none   |
| `finishedAt`          | when it ended                                                                     |

Plus the system fields of the repository (`createdAt`, `updatedAt`, `_revision`, ...). The FQN
starts with `leyyo.`, which `@leyyo/entity` refuses to applications (a broker refuses those
topics); the package passes the repository option `leyyoOwned`, added to entity-mono for it. The
entity writes no record events of its own (no trash, no lookup fields, no relations to it).

### 5.5 Driving and recovery

- A driver writes the run before every try (`attempts`, `owner`, `leaseUntil = now +
SagaSettings.leaseMs`) and after every step (`step`, `results`), always with the revision it
  read. `RevisionConflictError` (or a missing record) means another driver took the run over: this
  one stops and `start` answers the run as stored.
- `start` drives the run in the caller's flow. A failure of the store of the runs is thrown; the
  run is left with its lease and taken over later.
- `SagaHost` (on the lifecycle when the package is imported) makes the repository at bootstrap, so
  `leyyo run entity.schema` plans its collection. The recovery is `FlowHost` of `@leyyo/flow` since
  2026-11-26: a round at start and one every `FlowSettings.intervalMs` (10 s) lists the `running` and
  `compensating` runs of the sagas defined in the process whose lease ran out (at most
  `batchSize`), claims each with a revision update, and drives it on. A round drives its runs one
  after the other.
- Every step and compensation runs in the isolation of the call that started the run
  (`entityContext.runIn` with `isolation`, review 11b-50, 2026-12-02): a run taken over by
  `recover`, woken or signalled in a process that serves another tenant still writes as its own.
  `start` keeps the isolation values the call has for the isolation names of the repositories of
  the process; never the caller's identity. Tests: saga-t55, saga-t56. A run is read and moved by
  its id only in its isolation (`sagaIsolation.isOwn`: `find`, `retryCompensation`, `close`, and
  `start` with a taken id answer a run of another tenant as missing or `id-taken`); a call without
  isolation values reaches any. Test: saga-t57.
- A 401 / 403 in a resumed run (2026-12-02, the rest of review 11b-50): the driver is told when a run
  goes on outside the call that started it (`sagaDriver.resume` from `recover`, the waits and
  the wakes; `drive` from `start` and a person's `retryCompensation`). There a
  step refused with `UnauthorizedError` or `ForbiddenError` (or a subclass) stops the run: `failed`,
  the refusal as `error`, `step` at the last completed one, nothing undone, logged as an error with
  the fix. Decided against the other two ways: compensating (the refusal says the run has no
  caller, not that the work is refused; undoing what the user was allowed to do loses it) and
  retrying with a renewal of the stored identity (the run keeps no identity on purpose: a run going
  on later never acts as that user, and a refresh token kept in the run store would be a credential
  at rest). A person retries the compensation in their own call, or closes the run. Tests:
  saga-t58, saga-t59.
- Steps run at least once and may run twice (a retry; a pod that died after the command and before
  the write), so commands are idempotent by `ctx.key`.
- Changed on 2026-12-24 (audit saga-1, saga-2, saga-4, saga-5 and two defects found beside them): the
  lease is renewed while a command runs, so `leaseMs` no longer has to be longer than a step;
  take-overs from dead drivers are counted (`maxTakeOvers`), and past them the run is undone; the
  drain waits for the running step and lets the run go; a try past its time is aborted and waited
  for before what follows it; a result that cannot be kept is `SagaResultError` and never sends the
  command again; an event that comes before its wait is kept like an early reply, and only a run that
  started before it takes it. The run looks for it before it leaves `running`, right after the wait is
  written (the race with `signal`), and before a wait or a deadline that is over undoes anything; a
  look after the write alone lost the event with its pod. Tests: flow-t326 to flow-t342, flow-t379 to
  flow-t381, flow-t394 to flow-t401, flow-t407.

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

Most sagas of the platform are a few commands that answer within seconds; the record store and
the outbox the services have already cover them. A Temporal driver (`@leyyo/flow-saga-temporal`) comes
when long-running processes are needed (flow-31); the step definitions (`run` / `compensate` as
commands) stay the same, the driver keeps the state and the recovery in Temporal instead.

Built on 2026-11-26 (flow-31, decided by the user the same day): `@leyyo/flow-saga-temporal`. One
workflow, `leyyoSaga`, runs every saga from a plan the starting process makes of its definition
(step names and kinds, `retry`, `timeoutMs`, the events of the waits; never the functions). Each
`run` step and compensation is an activity in the worker, where the sagas are defined too: it
builds the command with the step's function and sends it with `@leyyo/cqrs`; an error leaves as a
Temporal `ApplicationFailure` named by the FQN of its class, non-retryable when it is a refusal
(`isRetryable`), so Temporal tries again only runtime failures, with the step's retry. A
`waitFor` step waits for the signal `leyyo.flow.saga.event` (`temporalSagas.signal(id, event, key,
data)`); the saga's `timeoutMs` is a cancellation scope around each step. The query
`leyyo.flow.saga.state` answers where a run is (`temporalSagas.find`). The end calls the
application's `onEnd` with the topic of the end (no outbox on Temporal). Unlike the record store,
a signal names its run and `retryCompensation`, `close` and the saga metrics are not there yet.
`Saga.spec` (new in `@leyyo/flow-saga`) gives the driver the definition. The local server is the
container `ly-temporal` (`FLOW_TEMPORAL_ADDRESS`).

Fixed the same day after the site session's review: ids are never reused (a start with the id of
an ended run answers it; another saga's id is `leyyo.flow.temporal.id-taken`), signals carry the
key and are kept until their wait, a try past `timeoutMs` is `SagaStepTimeoutError`, a wait is
bound only by its `waitFor.timeoutMs`, `onEnd` is tried 5 times and never keeps a run open, and the
worker follows the client's namespace.

flow-179, built 2026-11-26: a failed run keeps its workflow open; the updates
`leyyo.flow.saga.retry-compensation` and `leyyo.flow.saga.close` (refused by their validator for a
run that is not failed, or closed: `SagaRunNotFailedError`) handle it, and the update
`leyyo.flow.saga.ended` answers `result` once the end was handled. The end counts in `sagaMetrics`
of `@leyyo/flow-saga`, now public. `prepare` registers the keyword-list search attribute
`LeyyoSagaWait` (`{event}|{key}`), which the workflow keeps while it waits, so `signalWaiting(event,
key, data)` finds the runs like `sagas.signal`. Also from the site's review: a workflow Temporal
closed is answered as `failed` with `WorkflowClosedError`, a run without the saga in its memo is
answered, the end is logged and counted once, and a run keeps at most 100 events of its own waits.

Tries end before what follows them, 2026-12-24 (audit saga-temporal-2): Temporal's
`startToCloseTimeout` fails a try in the workflow while its command goes on in the worker, so the
compensation overtook the step. The activity now keeps the limit itself (the step's `timeoutMs`, or
what is left of the saga's by the server's times): it aborts `callSignal`, waits for the command to
end, at most `SETTLE_MS` (one minute) more, and only then fails; Temporal's own limit lies beyond
that, a heartbeat finds a dead worker, and a step cancelled at the saga's deadline is waited for
(`WAIT_CANCELLATION_COMPLETED`). A step without `timeoutMs` has no limit, as on the record store. The
patch `leyyo.flow.saga.ended-tries`, asked once at the start of a run, keeps older runs replaying.
Tests: flow-t320 to flow-t324.

Tenants on Temporal, 2026-12-24 (audit saga-temporal-1): the isolation values travel in the workflow's
input, in every activity's call and in its memo, by which the client's methods check the caller as the
record store does. They are not in a search attribute: `signalWaiting` drops the runs of other tenants
after the query, which costs only when tenants share keys. Tests: flow-t384 to flow-t387.

### 5.7.1 Replies of queued commands (flow-27, 2026-11-26)

A step whose command goes through a queue answered only its job id. With `reply` of `cqrsQueue`
(cqrs-1, the user chose a durable reply queue), the worker of the other service answers on a reply
queue, which any pod of the sending service takes (`cqrsQueueReplies`). A step with `awaitReply`
waits for that reply like a `waitFor` of the event `leyyo.cqrs.reply` keyed by the job id;
`sagas.reply(reply)` (and `temporalSagas.reply`, after `prepare`) hands it on. A refused reply did
nothing, so only the steps before are undone; a reply that never comes (`timeoutMs`) undoes the
step too, as its command may have run. A reply faster than the write of the wait is kept
(`SagaEarlyReply` in `{collection}_replies`) and taken by the run before or right after it saves the
wait, or before the wait times out;
`sagas.reply` keeps it and signals again, so a run that saved its wait in between gets it at once.
The kept reply is dropped only after the run's write (a write that fails loses nothing), the
run's `waitKey` and `waitUntil` are cleared as on every end of a wait, and the recovery drops kept
replies no run took within `SagaSettings.replyKeepMs` (7 days).
On Temporal a reply no run waits for yet (the visibility lags) throws `ReplyNotTakenError` (503),
so the reply queue tries it again (found by the site session, 2026-11-26).

### 5.8 Later

In the `flow` section of leyyo/common-mono `docs/todo.md`: replies from a queue, waiting for events, a timeout of a whole run, metrics, a way
for a person to retry or close a failed run, and the Temporal driver.
