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

   ░██                                                                ░██
   ░██                                                                ░██
░████████░███████ ░█████████████ ░████████  ░███████ ░██░████░██████  ░██
   ░██  ░██    ░██░██   ░██   ░██░██    ░██░██    ░██░███         ░██ ░██
   ░██  ░█████████░██   ░██   ░██░██    ░██░██    ░██░██     ░███████ ░██
   ░██  ░██       ░██   ░██   ░██░███   ░██░██    ░██░██    ░██   ░██ ░██
    ░████░███████ ░██   ░██   ░██░██░█████  ░███████ ░██     ░█████░██░██
                                 ░██
                                 ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

Stability: experimental, no stability promise yet.

# @leyyo/flow-saga-temporal

The sagas of `@leyyo/flow-saga` on [Temporal](https://temporal.io): the same definitions
(`sagas.define`), with the state, the retries, the waits and the deadlines kept by a Temporal
cluster instead of the record store. For processes that wait for days, or when a Temporal cluster
is already there; for sagas of a few commands that answer in seconds, the record store of
`@leyyo/flow-saga` is enough (flow-mono `docs/design.md` 5.7).

```ts
import { temporalSagas } from '@leyyo/flow-saga-temporal';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection } from '@temporalio/worker';

// The process that starts runs.
temporalSagas.use({
  client: new Client({ connection: await Connection.connect({ address }) }),
  taskQueue: 'velo-sales-sagas', // `leyyo-sagas` by default
  onEnd: (topic, run) => broker.publish(topic, run), // `velo.sales.place-order.completed`, ...
});
await temporalSagas.start(placeOrder, { orderId: 'o-1' }, { id: 'o-1' });
const run = await temporalSagas.result('o-1'); // { status, results, error, compensationError }
await temporalSagas.find('o-1'); // where it is now, its `waiting` event and key
await temporalSagas.signal('o-1', 'velo.payments.received', 'o-1', { amount: 90 }); // run, event, key, data

// A failed run (a compensation that kept failing) stays open until a person handles it.
await temporalSagas.retryCompensation('o-1'); // from the step where it stopped
await temporalSagas.close('o-1', 'refunded by hand'); // closedAt, closeNote; it stays failed

// The reply of a queued command for a step with awaitReply (after prepare); when no run waits
// for it yet (visibility lags), it throws ReplyNotTakenError (503) and the reply queue tries again:
// cqrsQueueReplies('payments.replies', (reply) => temporalSagas.reply(reply));

// Signals by event and key, like sagas.signal: prepare once at start, after use.
await temporalSagas.prepare(); // registers the search attribute LeyyoSagaWait
await temporalSagas.signalWaiting('velo.payments.received', 'o-1', { amount: 90 }); // how many runs

// The process that runs the steps: the sagas are defined there too.
// In the client's namespace unless `namespace` is given.
const worker = await temporalSagas.worker({
  connection: await NativeConnection.connect({ address }),
});
await worker.run(); // worker.shutdown() at the drain
```

- One workflow (`leyyoSaga`) runs every saga: the steps in order, each `run` step an activity that
  builds the command with the step's function and sends it with `@leyyo/cqrs` in the worker; a
  `waitFor` step waits for the signal of its event with its key, at most the `timeoutMs` of its
  `waitFor`; a signal that comes before the run reaches the wait is kept until then, and one with
  another key is not taken.
- A runtime failure (`sagas.isRetryable` or the step's `isRetryable`) is tried again by Temporal
  with the step's `retry` (the `SagaSettings` retry by default) and `timeoutMs` (no limit by
  default, as on the record store); a refusal is not. After a failure the completed steps are undone in reverse order, the
  failed one too when it failed at runtime; a compensation that keeps failing leaves the run
  `failed` with `compensationError`, and its workflow open until `retryCompensation` (from the
  compensation that failed; `compensated` or `failed` again) or `close` (`closedAt`,
  `closeNote`). Either on a run that is not failed, or closed, is `SagaRunNotFailedError`.
- `result` waits until the run ended (`completed`, `compensated` or `failed`) and its end was
  handled. A workflow Temporal closed by itself (terminated, cancelled, timed out) is answered as
  `failed` with `WorkflowClosedError` (409), its last state when a worker can replay it.
- A saga's `timeoutMs` ends the run with `leyyo.flow.saga.SagaTimeoutError`, a wait's with
  `leyyo.flow.saga.SagaWaitTimeoutError`; errors keep the FQN of their class (`name`).
- A try past the step's `timeoutMs` is `leyyo.flow.saga.SagaStepTimeoutError`, a runtime failure
  tried again like the others, whatever the step's `isRetryable` says. The try ends before what
  follows it: at its limit (the step's `timeoutMs`, or what is left of the saga's) the signal of
  the call (`callSignal.signal` of `@leyyo/core`, which outgoing HTTP calls take by themselves) is
  aborted, and the next try or the compensation starts only once the handler ended (flow-t320 to
  flow-t322). A handler that ignores the signal for one minute more is given up with an error in
  the log; only then may its work end after its undo.
- A running try tells Temporal every few seconds that its worker is alive; one silent for 30
  seconds (a dead process, a blocked event loop) is given up and tried again elsewhere.

  **Behaviour change (2026-12-24):** a step without `timeoutMs` was cut after one minute, and a try
  past its time went on behind its next try and its compensation, so a payment taken late stayed
  after its refund. Give a `timeoutMs` to a step whose handler may never answer: without one the run
  waits for it as long as its worker lives. Runs started before the update end as they began
  (flow-t324); update all workers of a task queue together, since an older one cannot go on with a
  run a newer one started.

- A start with the id of a run answers that run as it is, running or ended, and never runs it
  again (ids are never reused; flow-t186); the id of a run of another saga is the developer error
  `leyyo.flow.temporal.id-taken`. The step key of a command is
  `{runId}.{step}` (`.compensate` for its compensation), its `attempt` Temporal's.
- A run keeps the isolation values (the tenant) of the call that starts it, in its input and its
  memo: its commands, the keys of its waits, its compensations and `onEnd` run in them (flow-t384). A
  call of another tenant finds it missing (`RecordNotFoundError`, as for an id without a run), and
  a start with its id is `leyyo.flow.temporal.id-taken` (flow-t385); `signalWaiting` moves only the runs
  of the caller's tenant (flow-t386). A call without isolation values reaches every run, and `reply`
  goes by the job's id alone.

  **Behaviour change (2026-12-24):** the steps ran without a tenant, and every tenant could read, signal,
  close and undo the runs of the others. A run started before the update has no tenant: only a call
  without isolation values reaches it, and its steps go on without one. A missing run was
  `WorkflowNotFoundError` of Temporal.

- A result that is no JSON (a `BigInt`, a circle) is `leyyo.flow.saga.SagaResultError`: the command is
  not sent again and its step is undone (flow-t387).
- The end of a run is counted by `sagaMetrics` of `@leyyo/flow-saga` (`saga_runs_total`,
  `saga_run_duration_seconds`), logged once, and given to `onEnd` with the topic of its end; there
  is no outbox on Temporal, so the application publishes it. An `onEnd` that keeps failing is tried
  5 times, then logged; the run ends anyway.
- A run keeps at most 100 events that no wait took yet, only of the events its waits take; the
  oldest is dropped with a warning.
- `signalWaiting` finds the runs through Temporal's visibility, which follows a wait a moment
  later: a signal right after a run reached its wait may find none. Only runs started after
  `prepare` are found; without it, `signalWaiting` is `leyyo.flow.temporal.not-prepared`.
- Unlike the record store: there is no `recover` (Temporal resumes the workflows), and a run
  started before 0.1.2 has no saga in its memo, so a start with its id answers it whatever saga
  asks.

Local server: the container `ly-temporal` (`FLOW_TEMPORAL_ADDRESS=127.0.0.1:47233`,
`FLOW_TEMPORAL_NAMESPACE=default`); the tests are skipped without the address.
