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

 ░███████  ░██████  ░████████ ░██████
░██             ░██░██    ░██      ░██
 ░███████  ░███████░██    ░██ ░███████
       ░██░██   ░██░██   ░███░██   ░██
 ░███████  ░█████░██░█████░██ ░█████░██
                          ░██
                    ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 saga
🟩 process-manager
🟩 cqrs
🟩 compensation
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/flow-saga

A business process over several services, step by step: every step sends a command through
`cqrsCommands.send` of `@leyyo/cqrs` (handled here or routed to another service), and when a step
fails the completed steps are undone in reverse order by their compensating commands. The state of
every run is a record of the entity `leyyo.flow.saga.SagaRun` (`@leyyo/entity`), written after every
step with its revision; the end of a run goes to the outbox in the same transaction as its last
state.

## Install

```sh
npm i @leyyo/flow-saga @leyyo/flow @leyyo/cqrs @leyyo/entity @leyyo/util-retry @leyyo/core
```

The record store of the runs needs transactions (the end event is written with the run), like the
outbox of `@leyyo/entity`. `leyyo run entity.schema` creates the collection `leyyo_saga_runs`.

## Usage

```ts
import { sagas } from '@leyyo/flow-saga';
import { ReserveStock, ReleaseStock } from '@velo/stock-contracts';
import { ChargeCard, RefundCard } from '@velo/payment-contracts';
import { ShipOrder } from '@velo/shipping-contracts';

interface PlaceOrderData {
  readonly orderId: string;
  readonly amount: number;
}

export const placeOrder = sagas.define<PlaceOrderData>({
  fqn: FQN.of('PlaceOrder'), // velo.sales.PlaceOrder
  steps: [
    {
      name: 'reserve-stock',
      run: (data, ctx) =>
        Object.assign(new ReserveStock(), { orderId: data.orderId, key: ctx.key }),
      compensate: (data, results) =>
        Object.assign(new ReleaseStock(), { reservationId: results['reserve-stock'] as string }),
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
        Object.assign(new RefundCard(), { paymentId: results['charge'] as string }),
      retry: { times: 5, delayMs: 500 },
      timeoutMs: 10_000,
    },
    {
      name: 'ship',
      run: (data, ctx) => Object.assign(new ShipOrder(), { orderId: data.orderId, key: ctx.key }),
    },
  ],
});

// In a handler of the application, once it started:
const run = await placeOrder.start({ orderId, amount }, { id: `place-order-${orderId}` });
run.status; // 'completed' | 'compensated' | 'failed'
```

- **Steps.** `run` answers the command of the step; what its handler returns is kept (JSON) under
  the step's name, so later steps and compensations read `results['reserve-stock']`. `compensate`
  is optional; a step without it is skipped when the run is undone.
- **Idempotent steps.** A step may run more than once: a retry, or a pod that died after the
  command and before the run was written. `ctx.key` (`{runId}.{step}`, `{runId}.{step}.compensate`)
  is the idempotency key the command's handler keeps.
- **Only commands that answer.** A step's command is handled in the process or through a transport
  that answers with the handler's result (`@leyyo/cqrs-http`). A command routed to a queue
  (`@leyyo/cqrs-queue`) answers only the id of its job: the step would count as done before the
  work ran. `@leyyo/cqrs` does not tell which transport a class is routed to, so this is not
  checked; waiting for a reply from a queue is planned (`docs/todo.md` of leyyo/common-mono).
- **Failures.** An error with a 4xx status (but 408 and 429) or a `DeveloperError` is a refusal:
  the completed steps are undone at once, the refused step not. Any other error (5xx, a timeout,
  an error without a status) is a runtime failure: tried again with backoff (`retry`, else
  `SagaSettings`); after the last try the step is undone too, since its effect is unknown, then the
  ones before it. `sagas.isRetryable` is the default; a step may pass its own `isRetryable`.
- **Failed runs.** A compensation that keeps failing leaves the run `failed`, logged as an error
  with its end event: a person looks at it (`sagas.runs.list({ where: [{ name: 'status', op:
'eq', values: ['failed'] }] })`).
- **Statuses.** `SagaStatus`: `running`, `compensating`, `completed`, `compensated`, `failed`.

## Waiting for an event and deadlines

```ts
export const payByTransfer = sagas.define<PlaceOrderData>({
  fqn: FQN.of('PayByTransfer'),
  timeoutMs: 7 * 24 * 3_600_000, // the whole run; past it, what it did is undone
  steps: [
    { name: 'reserve-stock', run: ..., compensate: ... },
    {
      name: 'paid',
      // no command: the run waits for the event; its data is the step's result
      waitFor: {
        event: 'velo.payments.transfer-received',
        key: (data) => data.orderId,
        timeoutMs: 3 * 24 * 3_600_000,
      },
    },
    { name: 'ship', run: ... },
  ],
});

// In the handler of the bank's webhook:
await sagas.signal('velo.payments.transfer-received', orderId, { iban });
```

- A step has `run` or `waitFor`. A run that reaches a waiting step is `waiting`, holds no lease
  and is found by `sagas.signal(event, key, data)`, which goes on with it.
- An event that comes while its run still runs the steps before the wait is kept in
  `{collection}_replies` (`sagas.signal` answers 0) and taken by the run when it waits, once; one
  from before the run started is not (flow-t379, flow-t380), without a margin for clocks that differ
  between pods (flow-t401). The run looks for it before it waits, and once more before a wait or a
  deadline that is over undoes anything, so a pod that dies or a store that fails in between loses
  no event (flow-t394 to flow-t396). The latest event of a key replaces the
  one before it; one no run takes within `SagaSettings.replyKeepMs` is dropped.
- When a run fails to take an event, the other runs still get it, then `sagas.signal` throws the first
  error; sent again, it reaches the runs that are left (flow-t400).
- `sagas.signal` in a tenant's call moves only the runs of that tenant; a call without isolation
  values (a webhook, a job) those of every tenant (flow-t341).

  **Behaviour change (2026-12-24):** an early event was lost, and the run waited until its timeout.
  A signal in a tenant's call moved the waiting runs of the other tenants too, and the first run that
  failed kept the event from the runs after it.

- A wait past its `timeoutMs` fails with `SagaWaitTimeoutError` and the steps before it are undone.
  A run past the saga's `timeoutMs` fails with `SagaTimeoutError`: while it waits, while a step is
  tried again, or before its next step; what it did is undone.
- The times are woken by a delayer: timers of this process by default, delayed jobs of
  `@leyyo/delayed` with `sagas.use({ delayer: delayedDelayer('leyyo.flow.saga', (id, at) =>
sagas.wake(id, at)) })` of `@leyyo/flow-entity`. The recovery of `FlowHost` also wakes the
  waiting runs whose time passed, in case a wake was lost or the delayer failed (flow-t381).

## Replies of queued commands

```ts
import { cqrsQueue, cqrsQueueReplies } from '@leyyo/cqrs-queue';

cqrsCommands.route(ChargeCard, cqrsQueue({ queue: 'payments.charge-card', reply: 'payments.replies' }));
cqrsQueueReplies('payments.replies', (reply) => sagas.reply(reply));

{
  name: 'charge',
  awaitReply: { timeoutMs: 3_600_000 }, // the command goes through a queue with a reply queue
  run: (data, ctx) => Object.assign(new ChargeCard(), { orderId: data.orderId, key: ctx.key }),
  compensate: (_, results) => Object.assign(new Refund(), { paymentId: results['charge'] }),
}
```

- A step with `awaitReply` sends its command (`send` answers the job id), then the run is
  `waiting` for the reply of that job; `sagas.reply(reply)` goes on with its `result` as the
  step's result.
- A reply with an `error` (the handler refused) did nothing: the steps before are undone, with the
  error's name and message as the run's `error`.
- Past `timeoutMs` the wait fails with `SagaWaitTimeoutError` and the step is undone too, since its
  command may have run.
- A reply that comes before its run saved the wait (a worker faster than the write after the send)
  is kept in `{collection}_replies` (`SagaEarlyReply`, by job id) and taken by the run when it
  waits (dropped only once the run's write is done), or before its wait times out (flow-t407);
  `sagas.reply` answers 0 then. A kept reply no
  run takes within `SagaSettings.replyKeepMs` (7 days) is dropped by the recovery. `SagaHost`
  makes its repository at bootstrap with the runs'.

## Failed runs

A run whose compensation kept failing ends `failed` and waits for a person:

```ts
await sagas.retryCompensation(id); // tries the compensation again from the step where it stopped
await sagas.close(id, 'refunded by hand'); // marks it handled: closedAt, closeNote; it stays failed
```

Both refuse a run that is not `failed`, or one already closed, with `SagaRunNotFailedError` (409).
The failed runs a person still has to look at are `status = failed` without `closedAt`.

| Metric                      | Labels           |
| --------------------------- | ---------------- |
| `saga_runs_total`           | `saga`, `status` |
| `saga_run_duration_seconds` | `saga`, `status` |

`sagaMetrics` is public: another driver (`@leyyo/flow-saga-temporal`) counts its runs with
`sagaMetrics.finished(saga, status, seconds)`, so one dashboard shows every saga.

## End events

The last write of a run and its event go in one transaction to the outbox of `@leyyo/entity`
(the `OutboxRelay` of the application publishes them). Topics are made of the saga's FQN, like the
topics of an entity: `velo.sales.PlaceOrder` gives `velo.sales.place-order.completed`,
`.compensated` and `.failed` (`placeOrder.topics`). The data is `{ saga, id, revision, status,
data, results, error?, compensationError? }`; keep the saga's data small and free of secrets.

## On Temporal

`placeOrder.spec` is the definition as `sagas.define` checked it; `@leyyo/flow-saga-temporal`
runs the same steps on a Temporal cluster (`temporalSagas.start(placeOrder, data)`).

## Recovery

A driver holds its run with a lease (`owner`, `leaseUntil`, renewed before every try and every
third of `leaseMs` while a command runs). `SagaHost`
joins the lifecycle when the package is imported and makes the repository of the runs at
bootstrap. The recovery is `FlowHost` of `@leyyo/flow`, shared with the other kinds of flow runs:
from the ready stage to the drain it takes over every `running` or `compensating` run of the sagas
defined in the process whose lease ran out (`sagas.recover()`, a round at start and one every
`FlowSettings.intervalMs` of `@leyyo/flow`). Every write of a run checks its revision: a driver whose
run was taken over stops at its next write and `start` answers the run as it is stored.

| Setting (`leyyo.flow.saga.SagaSettings`) | Default | What it is                                                        |
| ---------------------------------------- | ------- | ----------------------------------------------------------------- |
| `leaseMs`                                | 60 000  | how long a driver holds a run; renewed while its command runs     |
| `maxTakeOvers`                           | 3       | the take-overs from dead drivers without a step written meanwhile |
| `batchSize`                              | 50      | the runs a round takes at most (1 to 100)                         |
| `retryTimes`                             | 3       | the tries after the first one, for steps without `retry`          |
| `retryDelayMs`                           | 200     | the first wait, doubled with every try                            |
| `retryMaxDelayMs`                        | 10 000  | the longest wait                                                  |
| `replyKeepMs`                            | 7 days  | how long an early reply or event is kept for its run              |

- **The drain.** When the application stops, no step begins any more, the running ones are waited
  for within the hook's budget, and every run is let go, so another pod goes on with it at its next
  round. A step that outlasts the budget keeps its lease (flow-t326 to flow-t328).
- **A step past its `timeoutMs`.** The signal of its call (`callSignal.signal` of `@leyyo/core`) is
  aborted, and the next try or the compensation starts only once the handler ended; one that
  ignores the signal for one minute more is given up with an error in the log (flow-t329 to
  flow-t331). Its step is undone too, also when `isRetryable` says no, since it may have done its
  work.
- **A long step.** Its lease is renewed, so no other pod sends its command again. Give a `timeoutMs`
  to a step whose handler may never answer: without one the run is held as long as its pod lives.
- **A step that kills its process.** After `maxTakeOvers` take-overs the run is undone with
  `SagaTakeOverLimitError`; one that was being undone ends `failed` (flow-t333 to flow-t336).
- **Results.** A result is kept as JSON in every store, also in memory: a `Date` is its text, a
  function is left out. One that is no JSON (a `BigInt`, a circle) or that the store refuses is
  `SagaResultError`: the command is not sent again, its step is undone (flow-t337 to flow-t340).

**Behaviour change (2026-12-24):** the drain waited for nothing; a try past its time went on behind
the next one and behind its compensation; a step longer than `leaseMs` was sent again by another
pod; a run was taken over without end; and a result that could not be kept sent its command again.

Where the runs live: `SagaRunEntity.create().configure({ store, collection, outboxCollection }).attach()`
before the application starts (`main`, `leyyo_saga_runs`, `leyyo_broker_outbox` by default, also without the setup).
The sagas keep their runs in one store, `main`: every pod finds, takes over and recovers a run
there, so another name is `leyyo.flow.saga.unknown-store` and a second `main`
`leyyo.flow.saga.name-taken` (saga-t30, saga-t60). The record store it names carries the
production checks: a memory record store is refused outside `development` and `test` there, with
its reason.

A run keeps the isolation values (the tenant) of the call that started it (`isolation` of the run,
one per isolation name of the repositories of the process, as `entityContext.isolation` reads it),
and every step and compensation runs in them (`entityContext.runIn`): a run taken over by the
recovery, woken or signalled in a process of another tenant still writes as its own tenant, and a
run without a tenant as none (flow-t342). Only
the isolation is kept, never the caller's identity or permissions (saga-t58).

A run is read and moved by its id only in its own isolation: `saga.find`, `sagas.retryCompensation`
and `sagas.close` of a call of another tenant answer it as missing (`RecordNotFoundError`), and
`start` with the id of another tenant's run is `leyyo.flow.saga.id-taken` without the run (saga-t57).
A call without isolation values (a job, the system) reaches any run; `sagas.runs` is the plain
repository of every tenant's runs.

Since a run keeps no identity, a run that goes on outside the call that started it (a take-over by
`recover`, a wake, an event, a reply) has no caller: a step refused there as not authenticated or not
authorized (`UnauthorizedError`, `ForbiddenError` and their subclasses, 401 and 403) is not a refusal
of the work. The run then stops `failed` with the refusal as its `error`, nothing undone, and is
logged as an error (saga-t58): undoing the steps the starting caller was allowed to do would be
wrong, and trying again with a renewed identity would need the identity kept. A person decides:
`sagas.retryCompensation(id)` undoes it in the person's own call and rights, `sagas.close(id)`
closes it as handled. The same refusal in the call that started the run undoes the steps as any
refusal does (saga-t59). A step that a resumed run must be able to run takes a service identity or
checks the run instead of a user.

## Developer errors

| Key                                                     | When                                                                                                                                                                                                                               |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `leyyo.flow.saga.invalid-fqn`                           | the FQN gives no valid topic, or starts with `leyyo.`                                                                                                                                                                              |
| `leyyo.flow.saga.no-steps`                              | a saga without steps                                                                                                                                                                                                               |
| `leyyo.flow.saga.invalid-step`                          | a step without a kebab-case name, a name given twice, neither or both of `run` and `waitFor`, a `waitFor`, an `awaitReply` without `run` or with a wrong `timeoutMs`, `compensate`, `timeoutMs` or `isRetryable` of the wrong kind |
| `leyyo.flow.saga.invalid-timeout`                       | a saga `timeoutMs` that is not a whole number from 1                                                                                                                                                                               |
| `leyyo.util.retry.invalid-options`                      | a wrong `retry` of a step                                                                                                                                                                                                          |
| `leyyo.flow.saga.duplicate`                             | a second `sagas.define` of an FQN                                                                                                                                                                                                  |
| `leyyo.flow.saga.id-taken`                              | `start` with the id of a run of another saga, or of another tenant                                                                                                                                                                 |
| `leyyo.flow.saga.late-attach`                           | `SagaRunEntity...attach()` after the repository of the runs was made                                                                                                                                                               |
| `leyyo.flow.saga.name-taken`                            | a second run store attached                                                                                                                                                                                                        |
| `leyyo.flow.saga.unknown-store`                         | a run store attached under another name than `main`                                                                                                                                                                                |
| `leyyo.flow.saga.entity.configured` / `.not-configured` | `configure` twice on one setup, `attach()` without it                                                                                                                                                                              |
| `leyyo.flow.saga.steps-changed`                         | a run whose saga has other steps now; the run fails and is logged (not thrown)                                                                                                                                                     |

Errors of the steps are kept in the run and its end event (`error`, `compensationError`: step,
name, message). The `name` is the FQN of the error's class (`leyyo.core.ConflictError`), the name
the error answers carry, so `findByFqn` of `@leyyo/core` revives the class; a class without an FQN
keeps its class name (`TypeError`), a thrown value that is not an error its `typeof` (`string`).
`SagaStepTimeoutError` (`leyyo.flow.saga.SagaStepTimeoutError`) is the runtime failure of a try slower
than its `timeoutMs`. `SagaWaitTimeoutError` (`leyyo.flow.saga.SagaWaitTimeoutError`) ends a wait past its
`timeoutMs`, `SagaTimeoutError` (`leyyo.flow.saga.SagaTimeoutError`) a run past the saga's.
