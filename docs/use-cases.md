# Use cases

The reasons behind features, written down when they were decided, so the examples, the tutorials
and the getting-started guide (Phase 6 of leyyo/common-mono's `todo.md`) can tell the story behind
each API. One section per feature: the situation, what NestJS does, what Leyyo offers, what it
brings to a team, and why it is shaped this way.

## The states of a rental bike: a state machine (2026-11-25)

**Situation.** Velo's rental e-bikes are available, rented, in repair or retired. A bike is rented
only with at least 20 % charge, a rental is written onto the bike, a repair charges it, and every
move is audited. The rules are scattered over `if`s in the services today, so a retired bike can be
rented when one of them forgets a check.

**In NestJS.** Nothing built in. Teams write a status enum and `if`s in each service, or add XState
(a front-end-first library with events, actors and its own interpreter) or a small npm package.

**What Leyyo offers.** `stateMachines.define<State, Doc>()({ ... })` with the states of a literal, a
matrix of moves (`from -> to`) and pools of named guards, actions and hooks. A move can name only a
function that exists (the compiler and the start-up check both say so). The machine keeps no
document: `transition({ from, to, doc, payload })` returns the changed copy, the caller saves it.

```ts
const FQN = defineNamespace('velo.rental');

const bikeMachine = stateMachines.define<BikeState, RentalBike>()({
  name: FQN.of('BikeState'),
  states: BikeStateItems,
  initial: 'available',
  guards: { isCharged: ({ doc }) => doc.batteryPercent >= 20 },
  actions: { charge: ({ doc }) => void (doc.batteryPercent = 100) },
  transitions: {
    available: { rented: { guard: 'isCharged' }, 'in-repair': true, retired: true },
    rented: { available: true },
    'in-repair': { available: { action: 'charge' } },
  },
});
const { to, doc } = await bikeMachine.transition({ from: bike.state, to: 'rented', doc: bike });
```

**What it brings.**

- One place for the rules of a status; a move that is not in the matrix fails with
  `TransitionNotAllowedError`, a guard that says no with `TransitionRefusedError`, both a `409`.
- An action that throws halfway changes nothing: it works on a copy.
- Several pods share one machine; the store decides who wins with the revision of the record
  (`@leyyo/flow-entity`, planned).

**Why it is shaped this way.** A machine that held the document and a lock would only protect one
process; the document lives in a database, so the machine is a pure function of it and the
concurrency stays where it can be enforced.

**flow-u24** flow-t3, flow-t4, flow-t5, flow-t6, flow-t7, flow-t8, flow-t9, flow-t10

## A shop machine that extends the fleet's (2026-11-25)

**Situation.** The shop sells retired rental bikes. Its machine is the fleet's with a `for-sale`
state, a price guard, and without the move `available -> retired`.

**In NestJS.** Copy the enum and the `if`s.

**What Leyyo offers.** `bikeMachine.extend<ShopBike>()({ ... })` adds states and functions and
changes moves; `false` removes one. The fleet's machine stays as it is.

**What it brings.** One definition of the shared moves; a change to the fleet's rules reaches the
shop's machine.

**Why it is shaped this way.** The extension is called in two steps (`extend<Doc>()(spec)`) so the
document type is given and the new names are still inferred; TypeScript infers nothing once one type
argument is given.

**flow-u25** flow-t11, flow-t12

## A machine kept in a database (2026-11-25)

**Situation.** The moves of a document type are set by an administrator and kept in a database;
the code holds only the functions.

**What Leyyo offers.** `machine.toJSON()` gives the machine without its functions;
`stateMachines.fromJson(json, { guards, actions, hooks })` makes it again and checks that every name
in the JSON has its function.

**What it brings.** A machine read from a database is checked like one written in code; a JSON that
names a missing function fails at start, not on the first move.

**flow-u26** flow-t13, flow-t14, flow-t15, flow-t45

## Moves by their names: events (2026-11-25)

**Situation.** The fleet's app has a "Report damage" button on a rented bike and on an available
one. The button should not know that both lead to `in-repair`, and a new state between them
(`inspection`) should not change every screen that reports damage.

**In NestJS.** The button calls an endpoint that sets the status by hand, or an XState machine
that the team wires to the status field itself.

**What Leyyo offers.** A machine may name its moves: `events: { 'report-damage': { available:
'in-repair', rented: 'in-repair' } }`, then `machine.send({ event: 'report-damage', from: bike.state,
doc: bike })`. Every event names a move of the matrix, so the move keeps its guard, action and
hooks; `listEvents(from)` gives the buttons of a state. Names are optional: a machine without
events works by target states as before.

**What it brings.**

- A screen and an API speak of what happens (`report-damage`), not of where the document lands.
- An event without a move from the state fails with `EventNotAllowedError` (a `409`).
- Extensions add events or take a move away with `false`, and the JSON keeps them.

**flow-u51** flow-t46, flow-t47, flow-t48, flow-t49, flow-t50

## A reservation that lapses: timeouts (2026-11-25)

**Situation.** A customer reserves a rental e-bike in the app. If nobody picks it up within two
hours, the bike is free again, the customer's name is taken off it and the app tells the customer.
A pick-up a minute before the time, or on another pod at the same moment, must not be undone.

**In NestJS.** A cron job that scans for old reservations, a timer in a queue, or a workflow of
`@nestjs/workflows` that sleeps two hours. In each, the check that the bike is still reserved, the
revision and the event are the team's code.

**What Leyyo offers.** The machine says it: `timeouts: { reserved: { after: 'PT2H', to:
'available', trigger: 'velo.rental.reservation-lapsed' } }`. `after` may be a function of the
document (one day for a VIP, three for others). `@leyyo/flow-entity` schedules a delayed job when
the bike enters `reserved`; right before it runs, the job reads the bike, and a bike that is no
longer reserved skips it (`record-moved-on`). Otherwise the move runs with its guard and action,
and the trigger goes to the outbox with the save.

**What it brings.**

- No scanning job and no timer to keep: the timeout survives restarts and runs once across pods.
- A pick-up that wins the race is never undone; the timeout finds the bike rented and does nothing.
- A timeout may change the document without a move (`action`) or only send an event (`trigger`).

**flow-u58** flow-t52, flow-t53, flow-t54, flow-t55, flow-t56, flow-t57

## The state field of an entity: moves saved with the record (2026-11-25)

**Situation.** The fleet keeps its bikes as records of an entity. A move must check its guard, run
its action, write the bike with the revision it read and tell the other services, all at once; a
`PATCH` that sets `state: 'rented'` must not skip the rules.

**In NestJS.** A service method per move with a status check, a version column and an event
publisher; nothing stops another endpoint from setting the status directly.

**What Leyyo offers.** `entityMachines.bind(bikeMachine, { entity: RentalBike, field: 'state' })`,
then `bikes.move(id, { to })` or `bikes.send(id, { event })`. The record is read, the machine runs,
and the changed fields, the new state and the moved event are written in one write with the
revision. `bikes.checkUpdate(next, current)` in the repository's `beforeUpdate` refuses a plain
change of the field with `StateChangeDeniedError` (409).

**What it brings.**

- The rules of a status live in the machine and nowhere else; no endpoint can go around them.
- The other services hear every move (`velo.rental.bike-state.moved`) exactly when it is saved.
- Two pods moving the same bike: the second write fails with `RevisionConflictError`.

**flow-u66** flow-t60, flow-t61, flow-t62, flow-t63, flow-t64, flow-t65, flow-t82, flow-t205

## The machine of a field in the API documents (2026-11-27)

**Situation.** A client, a code generator or an AI agent reads a bike's API document and sees
`state: string`. It cannot tell which states exist, which moves lead from `reserved`, or which
event picks a bike up, so the "where can this go next" buttons are typed by hand and drift from
the machine.

**What Leyyo offers.** `@IsState(() => bikeMachine)` on the field checks that a value is one of the
machine's states and tells the API documents of `@leyyo/doc` the machine: the field keeps its
`enum` of states and names the machine (`x-leyyo.stateMachine: 'velo.fleet.BikeState'`), and
the machine is written once per document (`x-leyyo.stateMachines`), guards and actions by name.
`entityMachines.bind` refuses a field whose `@IsState` names another machine.

**What it brings.**

- The document shows the possible moves of the field, never a copy typed by hand.
- Ten fields on one machine carry one copy of it.
- The flow packages and the documents never import each other: the rule's named properties are
  the meeting point.

**flow-u221** flow-t217, flow-t218, flow-t219, flow-t220

## Connectors the application attaches (2026-11-26)

**Situation.** Velo's flows send mail, SMS and calls to its own services. The flow engine should
not know any of them: a new channel must not change the engine, and an editor must show each one
with its form, its ports and its icon.

**In NestJS.** `@nestjs/workflows` (1.0.1) runs workflows written in code, whose steps call the
application's providers; it has no connectors and nothing an editor could show. For flows that are
drawn, teams embed Node-RED, n8n or another engine and write their nodes in that tool's own way.

**What Leyyo offers.** `flowConnectors.attach({ fqn, version, kind, input, output, ports, secrets,
sideEffects, look, execute })`. The input and output are DTO classes: `describe()` gives their JSON
Schemas for an editor (`ConnectorDescriptorJson` of `@leyyo/flow-types`), and `execute` checks the
input by their field rules before the connector runs. Ports have kinds (`positive`, `negative`,
...) that an editor colours; a connector gets only the secrets it names.

**What it brings.**

- A channel is a connector of the application; the engine stays the same.
- One DTO gives the form of the editor and the check of the value; they never drift apart.
- A new version of a connector is another connector, so flows built on the old one keep working.

**flow-u80** flow-t70, flow-t71, flow-t72, flow-t73, flow-t74, flow-t75, flow-t76, flow-t77

## One shape for every editor: the flow types (2026-11-26)

**Situation.** An editor in a browser draws flows and the palette of connectors; it must not load
the engine or Node.js to know their shapes.

**What Leyyo offers.** `@leyyo/flow-types`: `BlueprintJson` and `ConnectorDescriptorJson`, types
only, without dependencies.

**What it brings.** The editor and the engine speak the same JSON, checked by the compiler on both
sides.

**flow-u81** flow-t68

## Running a flow of nodes and ports (2026-11-26)

**Situation.** The shop confirms an order: a mail to the customer, an SMS to the shop when the mail
bounces, another one when the mail server fails. The steps and their ways are a blueprint drawn in
an editor, not code.

**In NestJS.** `@nestjs/workflows` runs such a process durably in the application's own database,
but as a class in TypeScript, not as a blueprint: a change of the steps is a deploy. A flow drawn in
an editor needs an embedded engine (n8n, Node-RED) with its own runtime and storage.

**What Leyyo offers.** `flowEngine.start(blueprint, { input, ctx, settings, secrets })` checks the
blueprint, runs its nodes along the edges of the ports their connectors answer, fills references
(`{{node-1.email}}`, `{{$ctx.tenant}}`) and writes the run after every step to the attached run
store. A failed step takes the node's `error` edge with the error's FQN; a loop stops at
`maxSteps`.

**What it brings.**

- A flow is data: drawn, checked and run without code of its own.
- A failure can lead somewhere (the `error` edge) instead of ending the run.
- Every step is written, with a step key a connector uses to stay idempotent.

**flow-u93** flow-t83, flow-t84, flow-t85, flow-t86, flow-t87, flow-t88, flow-t89, flow-t90

## Branches and joins: If, Switch, Merge (2026-11-26)

**Situation.** The shop sends VIP orders from the Netherlands and Türkiye to a manager, large ones
to the warehouse and the rest to the shop, picks a box by the size, and packs an order only when the
stock check and the payment check have both answered.

**In NestJS.** Code: in a workflow of `@nestjs/workflows` the branches are `if`s, and steps side by
side are joined with `Promise.all`. For a drawn flow, the gateways of an embedded engine.

**What Leyyo offers.** Built-in logic nodes: `If` (branches of conditions with the operators of
`pag`), `Switch` (cases of values) and `Merge` (`all` waits for every entering edge, `any` goes on
with the first). Their ports are the node's own, so one `If` has two branches and another five.

**What it brings.**

- Routing is part of the drawn flow, with the same operators as the filters of every list.
- A join that waits for parallel checks, without code that counts them; when a check can no longer
  come, the run fails and names it instead of ending as if the order was packed.

**flow-u98** flow-t91, flow-t92, flow-t94, flow-t95, flow-t96, flow-t97, flow-t184, flow-t308, flow-t309, flow-t310, flow-t311, flow-t312, flow-t313

## Waiting for a bank transfer: waits, signals and recovery (2026-11-26)

**Situation.** An order paid by bank transfer ships when the money comes; if it does not come
within three days, the customer gets a reminder. A deploy in the middle must not lose the order.

**In NestJS.** `@nestjs/workflows` does this for a workflow in code: `ctx.waitForSignal()` parks the
instance in the database until the signal comes or its `timeout` passes, `ctx.sleep()` waits a time,
and another worker goes on with an instance whose process died. Without it, a status column, a cron
job that scans it and a webhook handler that updates it.

**What Leyyo offers.** A `Wait` node (`signal: 'order-paid'`, `key: '{{$input.orderId}}'`,
`timeoutMs`) leaves by `default` when `flowEngine.signal('order-paid', orderId, data)` comes, by
`timeout` when the attached delayer wakes the run. A `Delay` waits a time. Every step renews the
run's lease; `flowEngine.recover()` takes over a run whose process died. A failing step is tried
again by its connector's `defaults.retry`.

**What it brings.**

- A flow that waits for days is a node, not a status column with a cron job.
- The webhook only sends the signal; the flow knows what comes next.
- A run outlives the pod that drives it.

**flow-u105** flow-t99, flow-t100, flow-t101, flow-t102, flow-t103, flow-t104, flow-t183

## One recovery for every kind of run (2026-11-26)

**Situation.** The engine's runs and, next, the sagas' runs must be taken over when their pod dies;
two loops that each poll their store would double the work and the settings.

**What Leyyo offers.** `@leyyo/flow`: each kind registers its recovery with `flowRecoveries`, and
`FlowHost` runs them all from the ready stage to the drain, every `FlowSettings.intervalMs`. A
failing recovery is logged and the others still run.

**What it brings.** One loop, one setting, one place to look when runs are stuck.

**flow-u114** flow-t110, flow-t111, flow-t112, flow-t113

## Flow runs that survive restarts: record stores and delayed jobs (2026-11-26)

**Situation.** A run that waits three days for a bank transfer must survive deploys, be woken
once across pods, and be found by the webhook's signal.

**What Leyyo offers.** `FlowRunRecords` of `@leyyo/flow-records` (since 2026-12-02; before,
`entityRunStore()` of `@leyyo/flow-entity`), `FlowBlueprintEntity` and `delayedDelayer(...)` of
`@leyyo/flow-entity`, each attached by name (`create().configure({ store }).attach()`): runs are system records and blueprints entity records in the service's own
database, a signal and the recovery find runs by queries, and waits are delayed jobs.

**What it brings.** The engine runs on the database the service has; no workflow cluster.

**flow-u119** flow-t116, flow-t243, flow-t244, flow-t245, flow-t246, flow-t247, flow-t251

## Flow runs on any database, named as the platform's own tables (2026-12-02)

**Situation.** A service keeps its flows' runs in the database it has, PostgreSQL in one team and
MongoDB or Couchbase in another; a database administrator must see at a glance which tables are the
platform's, and a run must never be cached, versioned into history or sent to the outbox like a
business record.

**What Leyyo offers.** `FlowRunRecords.create().configure({ store }).attach()` of `@leyyo/flow-records`: the runs are system
records of `@leyyo/record` on any record store, in `leyyo_flow_runs` and
`leyyo_flow_run_signals` (the prefix `RECORD_TABLE_PREFIX`), each run written by revision, a signal
found through its own collection, the stale runs through an index. The blueprints, tasks and tables,
which people edit, stay entities.

**What it brings.** One run store for every database the service may use, no driver of the flows'
own, and system tables that cannot be mistaken for the application's.

**flow-u254** flow-t243, flow-t244, flow-t245, flow-t246, flow-t247, flow-t248, flow-t249, flow-t250, flow-t251

## Flow runs on every pod: a queue (2026-11-26)

**Situation.** The shop runs thousands of flows a day; one pod must not drive them all, and a pod
that takes a run must not lose it when it dies.

**What Leyyo offers.** `flowEngine.use({ queue })` with a `FlowQueue` that adds a job of the
application's queue (`@leyyo/queue`); its worker calls `flowEngine.drive(runId)` on whichever pod
takes the job. The run's lease keeps two pods from driving it, and the recovery hands a run whose
job was lost to the queue again.

**What it brings.** Flows spread over the pods of a service with the queue it has; the engine knows
no queue system.

**flow-u124** flow-t121, flow-t122, flow-t123

## A flow for every order: triggers (2026-11-26)

**Situation.** Every order the shop's webhook receives starts the confirmation flow; publishing a
new version of the flow must switch the webhook over, and a deploy must not leave it listening.

**What Leyyo offers.** A trigger connector (`listen` with `emit`) at the start of a blueprint and
`flowEngine.activate(blueprint)`: the trigger listens from the ready stage to the drain, each emit
starts a run, `deactivate` stops it. Inputs given as JSON Schemas are checked with Ajv.

**What it brings.** Flows start themselves from events, without a handler per flow.

**flow-u129** flow-t126, flow-t127, flow-t128

## Drafts, published and archived flows (2026-11-26)

**Situation.** A clerk edits the shop's order flow for a week before it goes live; once live, the
runs started on it must never see it change, and replacing it with a new version must stop the old
one's webhook without breaking the orders it is handling.

**What Leyyo offers.** `flowBlueprints` of `@leyyo/flow-entity`: `saveDraft` keeps a draft that may
change, `publish` checks it and lets its triggers listen, `archive` stops them while its runs go
on; the moves are a state machine of `@leyyo/flow-fsm`, so a move it lacks is
`TransitionNotAllowedError`, and a draft saved over a published version is
`BlueprintPublishedError`.

**What it brings.** Editing and going live are two steps, and a version that ran is the version
that stays.

**flow-u137** flow-t133, flow-t134, flow-t135, flow-t136

## One payment flow that every flow calls (2026-11-26)

**Situation.** The shop's order, subscription and repair flows all charge a card the same way; the
payment steps must be written once, run on their own record, and a failed or cancelled payment
must reach the flow that waited for it.

**What Leyyo offers.** The built-in node `FlowCall`: `wait` goes on with the callee's outputs or by
`error` with its failure, `start` goes on at once; the callee is a run of its own that names its
caller and gets its `$ctx`. `flowEngine.checkCalls` refuses flows that call each other and
callees that are not published; `maxCallDepth` stops what only shows at run time;
`flowEngine.cancel` cancels a run with the runs it waits for, which close their open human
tasks as `cancelled`, so nobody answers a task of a stopped flow.

**What it brings.** Shared sub-flows without copies, with records small enough to keep for years.

**flow-u147** flow-t140, flow-t141, flow-t142, flow-t143, flow-t144, flow-t145, flow-t146, flow-t222

## An expense claim a manager approves: human tasks (2026-11-26)

**Situation.** An employee's expense claim waits for their manager or anyone in finance; a
rejection needs a reason, the employee may not approve their own claim, a board decision needs two
votes but one veto is enough, and a claim nobody answers in three days goes to escalation.

**What Leyyo offers.** The built-in node `Task`: its buttons are ports with kinds, a JSON Schema
checks the form's data, a button may ask for its own fields; `assignees` by user, role and group
(references fill them from the run), `requester` for four eyes, `quorum` and `decisive` for
several people, `dueMs` for the `timeout` port. `flowTasks.inbox(actor)` lists the open tasks a
person may answer; `claim`, `release`, `delegate`, `complete` and `cancel` work on them, and
`FlowTaskEntity` keeps them in the service's database.

**What it brings.** Approvals inside the flow, without a second workflow product; the application
draws only the inbox.

**flow-u154** flow-t148, flow-t149, flow-t150, flow-t151, flow-t152, flow-t153, flow-t155, flow-t182

## A claim nobody answers: reminders and escalations (2026-11-26)

**Situation.** An expense claim sits with a manager on holiday; the employee wants it reminded
daily, the manager wants to push it to tomorrow, and after two days the finance lead must be able
to answer it too.

**What Leyyo offers.** `remindMs` and `flowTasks.onRemind` remind until the deadline,
`flowTasks.snooze` moves the next reminder, `escalations` add assignees after their time
(`flowTasks.onEscalate`), on timers or delayed jobs; publishing refuses a button that leads
nowhere.

**What it brings.** Tasks that do not stall, without a scheduler written for each flow.

**flow-u203** flow-t200, flow-t201, flow-t202, flow-t204

## Trying a flow before it is published: simulation (2026-11-26)

**Situation.** The clerk who builds the confirmation flow wants to see what happens when the email
bounces, without mailing a customer, waiting a day or reading the signing key.

**What Leyyo offers.** `flowEngine.simulate(blueprint, { samples, scenario })`: samples answer the
nodes with side effects (an output and a port, or an error), a scenario picks one per node, pure
nodes and logic run for real, delays pass at once, secrets are placeholders. The answer is a trace
of every step, the nodes never reached and the problems (samples off their schema, side effects
without samples, waits nobody answers).

**What it brings.** A flow tried in the editor and asserted in CI with the same samples.

**flow-u161** flow-t156, flow-t157, flow-t158, flow-t159, flow-t160, flow-t185

## Every failure tried in CI: scenarios, callees and kept samples (2026-11-26)

**Situation.** The order flow has a dozen samples, a payment flow it calls, and a team that wants
every failing path of it tried before each deploy.

**What Leyyo offers.** `flowEngine.scenarios(blueprint, samples)` makes one scenario per sample
that leaves by a negative or error port; `callees` simulates the called payment flow with its own
samples; the trace shows the callee and the state changes; `flowBlueprints.saveSamples` keeps the
samples with the version.

**What it brings.** The failures of a flow tried as a matter of course, with samples that travel
with the flow.

**flow-u199** flow-t196, flow-t197, flow-t198

## Prices from tables: lookups and decision tables (2026-11-26)

**Situation.** The shop's pricing flow needs the tax rate of a country and the discount of a
customer; finance changes the rates and the discount rules more often than the flow.

**What Leyyo offers.** The built-in nodes `Lookup` (a key to a value with a default, or the port
`missing`) and `DecisionTable` (rows of conditions with the operators of the filters, the hit
policies first, unique and all, the port `no-match`); a table sits in the node or is named and
read from a table store the application attaches, so several flows share it.

**What it brings.** Business rules as data that a person edits and a simulation tries, not code.

**flow-u165** flow-t162, flow-t163, flow-t164

## Rates that finance changes: named tables on entities (2026-11-26)

**Situation.** Finance publishes a new tax table every quarter; the flows that price orders name
the table they were built on, and a running flow must never see its table change.

**What Leyyo offers.** `FlowTableEntity` of `@leyyo/flow-entity`: tables saved by name and
version (`velo.tax.Rates@2`) in the service's database, a kept version never changing, read by the
`Lookup` and `DecisionTable` nodes from the table store `main` (`flowTableStores`).

**What it brings.** Business tables that change without a deploy and without touching running flows.

**flow-u195** flow-t194

## Totals without code: expressions (2026-11-26)

**Situation.** The shop's flow needs the total of an order and a line for its invoice; a mapping
or a table cannot compute them, and code typed into a blueprint would run on the server.

**What Leyyo offers.** `@leyyo/flow-expression`: the node `Expression` evaluates a JSONata
expression over the values references give it (`$sum(items.(price * qty))`), without `eval`; a
broken expression is refused when the flow is checked, a failing one is `ExpressionFailedError`.

**What it brings.** The computations of a flow as data an editor shows, with no code to deploy.

**flow-u169** flow-t166, flow-t167, flow-t168, flow-t181

## A few lines of a partner's code, isolated: the Code node (2026-11-26)

**Situation.** A partner maps its own order format inside a flow and cannot ship a connector to
the shop's repository; code typed into an editor must not reach the server, other tenants or the
secrets, nor block a pod with a loop.

**What Leyyo offers.** `@leyyo/flow-code`, off until `flowCode.enable()`: the node `Code` runs
JavaScript in QuickJS on WebAssembly, a fresh sandbox per run without network, files, timers or
host objects, stopped at its time and memory limits (`CodeLimitError`); `flowCode.permission`
names who may write such code.

**What it brings.** The rare case that needs code, without remote code execution.

**flow-u173** flow-t170, flow-t171, flow-t172, flow-t180

## A saga that waits for days, on Temporal (2026-11-26)

**Situation.** A service whose company already runs Temporal wants its order sagas there: waits of
days for a bank transfer, the retries and the deadlines kept by the cluster, the history in
Temporal's UI.

**What Leyyo offers.** `@leyyo/flow-saga-temporal`: the same `sagas.define` steps, started with
`temporalSagas.start(saga, data, { id })` and run by `temporalSagas.worker(...)`; refusals undo
the completed steps at once, runtime failures are tried again by Temporal with the step's retry,
waits end with `temporalSagas.signal`, the saga's `timeoutMs` undoes a late run, and `onEnd`
publishes the end.

**What it brings.** One way to write a saga, two places to keep it: the service's database or
Temporal.

**flow-u178** flow-t174, flow-t175, flow-t176, flow-t177, flow-t186, flow-t187, flow-t188, flow-t189, flow-t190, flow-t191, flow-t192

## Flows that move between environments: export, preflight, import (2026-11-26)

**Situation.** The order flow is built and tried on staging and must reach production with the
payment flow it calls, without a connector missing there and without changing a version that
production already runs; the payment flow is published again every month, and the order flow
should always call its latest version.

**What Leyyo offers.** A `FlowCall` without a version runs the latest published version, pinned
for each run. `flowExports.manifest` (and `flowBlueprints.export(refs, { withSamples })`) carries
the flows, the flows they call, their connectors and samples; `preflight` names what stops the
import; `import` keeps them (as drafts on entities, for a person to publish).

**What it brings.** Flows promoted like code, checked before they land.

**flow-u209** flow-t206, flow-t207, flow-t208, flow-t210, flow-t211, flow-t215

## Deadlines in working hours, and who did what (2026-11-26)

**Situation.** An approval is due in two working days, not over the weekend, and the audit asks who
claimed, delegated and approved each claim.

**What Leyyo offers.** `flowTasks.useCalendar(workdayCalendar(...))` counts deadlines, reminders,
escalations and snoozes in working hours with holidays; every change of a task is in its `log`
and goes to `flowTasks.onLogged` for the history.

**What it brings.** Fair deadlines and an audit trail of every task, written once.

**flow-u214** flow-t212, flow-t213

## Names an editor makes, outcomes a dashboard counts (2026-11-26)

**Situation.** An editor adds nodes without asking for a name, and samples and runs refer to them
for good; the operations team wants to see which flows end badly.

**What Leyyo offers.** `blueprintIds.addNode` and `addEdge` give `node-{n}` and `edge-{n}` with a
counter kept in the blueprint; the engine counts every step by the kind of the port it left by
(`flow_steps_total{port_kind}`) and every run by how it ended (`flow_runs_total`).

**What it brings.** Ids that never come back after a delete, and the negative outcomes of every
flow on one dashboard.

**flow-u132** flow-t130, flow-t131

## Placing an order over stock, payment and shipping: a saga (2026-11-18)

**Situation.** Placing an order touches three services: the stock service reserves the items, the
payment service charges the card, the shipping service books a carrier. There is no transaction
across them. When the carrier refuses the parcel, the card has to be refunded and the items
released, in that order; when the payment service is down for a minute, the charge should be tried
again, not the whole order undone; and when the pod that drives the order dies in the middle, the
order must not stay half done.

**In NestJS.** The sagas of `@nestjs/cqrs` are RxJS streams that map events to commands in memory:
no state is kept and nothing undoes completed steps. `@nestjs/workflows` (1.0.1) covers this case:
`ctx.step(name, run, { compensate, retry, timeout })` keeps every result in the application's
database, tries a failed step again, undoes the completed ones in reverse order, and another worker
takes over an instance whose process died. A step that failed or timed out is not undone itself,
though its work may have been done, and the events of a run's end stay in the process.

**What Leyyo offers.** `sagas.define` lists the steps; each sends a command through
`cqrsCommands.send` of `@leyyo/cqrs` (in the process or routed to the owning service) and may have a
compensating command. The run is an entity record written after every step with its revision; its
end goes to the outbox in the same transaction.

```ts
export const placeOrder = sagas.define<PlaceOrderData>({
  fqn: FQN.of('PlaceOrder'),
  steps: [
    {
      name: 'reserve-stock',
      run: (data, ctx) =>
        Object.assign(new ReserveStock(), { orderId: data.orderId, key: ctx.key }),
      compensate: (data, results) =>
        Object.assign(new ReleaseStock(), { reservationId: results['reserve-stock'] }),
    },
    {
      name: 'charge',
      run: (data, ctx) =>
        Object.assign(new ChargeCard(), {
          orderId: data.orderId,
          amount: data.amount,
          key: ctx.key,
        }),
      compensate: (data, results) =>
        Object.assign(new RefundCard(), { paymentId: results['charge'] }),
      retry: { times: 5, delayMs: 500 },
    },
    {
      name: 'ship',
      run: (data, ctx) => Object.assign(new ShipOrder(), { orderId: data.orderId, key: ctx.key }),
    },
  ],
});

const run = await placeOrder.start({ orderId, amount }, { id: `place-order-${orderId}` });
```

**What it brings.**

- A refused step (a 4xx error) undoes the completed steps at once, last first; a runtime failure
  (5xx, a timeout) is tried again with backoff first.
- A compensation that keeps failing leaves the run `failed`, logged, with `{saga}.failed` in the
  outbox: a person knows, and nothing is undone twice.
- A pod that dies leaves the run with a lease; the recovery (`FlowHost` of `@leyyo/flow`) of another pod takes it over and goes on
  from the step it reached. Every write checks the revision, so two drivers never drive one run.
- `{saga}.completed`, `.compensated` and `.failed` reach the other services exactly when the run
  says so (the outbox in the run's transaction). The error of the run names its class by FQN
  (`leyyo.core.ConflictError`), so a consumer tells a declined card from an outage by the name the
  error answers carry, and revives the class with `findByFqn`.
- `start` with the order's id never starts the order twice.

**Why it is shaped this way.** The steps are the commands the services have already, so a saga
adds no new contract. The state lives in the service's own database next to its records, so the
end event shares their transaction and no workflow cluster is needed; a Temporal driver for
processes that wait for days is planned (flow-31). Steps are idempotent by `ctx.key`, since any
step may run twice after a crash.

**saga-u8** saga-t14, saga-t16, saga-t23, saga-t35

**saga-e31** saga-t15, saga-t17, saga-t19, saga-t36

## Waiting for a bank transfer, with deadlines: saga waits (2026-11-26)

**Situation.** An order paid by bank transfer reserves the bike, waits up to three days for the
money and ships; if the money does not come, the reservation is released. No order may stay open
for more than a week, whatever its steps do.

**In NestJS.** `ctx.waitForSignal()` of `@nestjs/workflows` waits with a `timeout` and answers
`null` when it passes; `ctx.fail()` then undoes the completed steps. The `timeout` of `@Workflow()`
bounds the whole run and undoes it by itself.

**What Leyyo offers.** A step with `waitFor: { event, key, timeoutMs }` instead of `run`; the
webhook calls `sagas.signal(event, orderId, data)`. A saga `timeoutMs` bounds the whole run. When a
time passes, the completed steps are undone like after a refused step (`SagaWaitTimeoutError`,
`SagaTimeoutError`); the times are woken by the delayer of `@leyyo/flow` (delayed jobs in
production).

**What it brings.**

- A saga that waits for days without a status column or a cron job.
- One place for the undo, whether a step refused, a wait ran out or the run took too long.

**saga-u44** saga-t38, saga-t39, saga-t40, saga-t41, saga-t42, saga-t43

## A person handles a failed saga run (2026-11-26)

**Situation.** The refund of an order kept failing while the payment service was down for an
hour; the run ended `failed`. Once the service is back, someone must finish the undo, or close the
run after refunding by hand.

**What Leyyo offers.** `sagas.retryCompensation(id)` goes on with the compensation from the step
where it stopped; `sagas.close(id, note)` marks the run handled. The runs end in
`saga_runs_total{saga, status}` and `saga_run_duration_seconds`.

**What it brings.** A failed run is a task with two buttons, not a database edit.

**saga-u48** saga-t45, saga-t46, saga-t47

## A payment through a queue, its result in the saga (2026-11-26)

**Situation.** The order saga charges the card through the payments service's queue; the next
step needs the id of the payment, and a declined card must undo the reservation.

**What Leyyo offers.** `awaitReply` on the step: the run waits for the reply of the queued command
(the reply queue of `@leyyo/cqrs-queue`), takes its result, or undoes the steps before on a
refusal, and undoes the step too when no reply comes in time; on Temporal the same with
`temporalSagas.reply`.

**What it brings.** Queued commands inside sagas, with their results, surviving restarts.

**saga-u52** saga-t49, saga-t50, saga-t51, saga-t53, saga-t54, flow-t193

## A refusal undoes, a runtime failure is tried again

**Situation.** The charge step of an order fails. When the card is declined (the payment service
answers 422), trying again is useless and the order must be undone; when the payment service is
restarting (503) or does not answer in time, the same charge should be tried again a moment later,
with the same idempotency key, so the card is never charged twice.

**In NestJS.** A step of `@nestjs/workflows` is tried again on every error, with the same
`idempotencyKey`, unless it throws `NonRetryableStepError` or its `retryIf` says no; telling a 422
from a 503 is that function, written by the team. A saga of `@nestjs/cqrs` does neither.

**What Leyyo offers.** The class of the error decides: a 4xx error (except 408 and 429) and a
`DeveloperError` refuse the step; everything else (5xx, a timeout, an error of a library) is a
runtime failure, tried again with the step's `retry`. A step with `timeoutMs` turns a slow try
into `SagaStepTimeoutError`, which is tried again too. A step may give its own `isRetryable`.

**What it brings.**

- A declined card undoes the order at once; an outage of a minute costs a few tries, not the order.
- Every try of a step has the same `ctx.key`, so the owning service can drop a repeated command.
- A step that keeps failing at runtime is undone with the steps before it once its tries are used.

**saga-u9** saga-t20, saga-t22

**saga-e32** saga-t21, saga-t18

## A run outlives the pod that drives it

**Situation.** The pod that drives an order is killed between the charge and the shipping (a
deploy, an out-of-memory). Nobody should have to find the half-done order by hand, and a pod that
was only slow must not drive the order next to the one that took it over.

**In NestJS.** `@nestjs/workflows` holds a running instance with a lease; when it runs out, another
worker claims the instance and replays its journal, and a worker that lost its lease can no longer
write. The in-memory saga of `@nestjs/cqrs` is gone with the process.

**What Leyyo offers.** A running run holds a lease (`leaseMs` of `SagaSettings`, 60000 by
default, longer than any step). `FlowHost` of `@leyyo/flow` calls `sagas.recover()` when the application is ready:
a run whose lease ran out is taken over and goes on from the step it reached; the steps before it
are not run again. Every write checks the run's revision, so a driver whose run was taken over
stops at its next write.

**What it brings.**

- A crash in the middle of an order ends as a completed or compensated order, not a stuck one.
- Two pods never drive one run; a slow pod finds out at its next write and stops.
- A run whose saga changed its steps since it started is not driven on a plan it never had: it
  fails and waits for a person.

**saga-u10** saga-t23, saga-t24

**saga-e33** saga-t25, saga-t26, saga-t27

## Saga definitions checked at startup

**Situation.** A developer copies a saga to start a new one and forgets to change its FQN, names a
step with a space, or configures where the runs are kept after the first run was read.

**In NestJS.** `@nestjs/workflows` refuses an empty name, two classes of one name and version, and a
class without `run()` at the start. The steps are code, so a wrong or repeated step name fails the
instance when it reaches the step. Nothing checks a saga of `@nestjs/cqrs`, an RxJS stream.

**What Leyyo offers.** `sagas.define` refuses, with a `DeveloperError` at import, a second saga of
the same FQN (`leyyo.flow.saga.duplicate`), an FQN that is not `{namespace}.{Name}` or that uses the
`leyyo` namespace (`leyyo.flow.saga.invalid-fqn`), no steps (`leyyo.flow.saga.no-steps`), and steps with a
name that is not kebab-case or repeats, without `run`, or with a `timeoutMs` of 0
(`leyyo.flow.saga.invalid-step`). Attaching the run store (`SagaRunEntity`) after the repository of the runs was made is
`leyyo.flow.saga.late-attach`. A second copy of the package in one process is refused when it is
imported.

**What it brings.**

- The mistake fails the start, with the saga's name, before any order is placed.
- The end events of a saga (`{saga}.completed`, ...) always get topic names a broker takes.

**saga-u11**

**saga-d34** saga-t28, saga-t29, saga-t30, saga-t13

## Stores attached by name (2026-12-11)

**The need.** A service keeps the runs of its flows in one database and an audit copy, or the
human tasks of two departments apart, and wants a forgotten store to fail at deploy time, not to
lose waiting runs in a pod's memory.

**What Leyyo offers.** One registry per kind of store (`flowRunStores`, `flowBlueprintStores`,
`flowTaskStores`, `flowTableStores` of `@leyyo/flow-engine`), filled by setups
(`FlowRunRecords.create().configure({ store: 'main' }).attach()`, `FlowTaskEntity`, ...); a memory
store outside development and test only with a stated reason (`FLOW_RUNS_MEMORY_REASON`, ...).

**What it brings.** The flow engine is attached like every other leyyo area (locks, webhooks,
delayed jobs), and production never runs flows in memory by accident.
