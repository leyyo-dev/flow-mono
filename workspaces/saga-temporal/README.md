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

# @leyyo/flow-saga-temporal

The sagas of `@leyyo/flow-saga` on [Temporal](https://temporal.io): the same definitions
(`sagas.define`), with the state, the retries, the waits and the deadlines kept by a Temporal
cluster instead of the entity store. For processes that wait for days, or when a Temporal cluster
is already there; for sagas of a few commands that answer in seconds, the entity store of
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
await temporalSagas.signal('o-1', 'velo.payments.received', { amount: 90 });

// The process that runs the steps: the sagas are defined there too.
const worker = await temporalSagas.worker({
  connection: await NativeConnection.connect({ address }),
});
await worker.run(); // worker.shutdown() at the drain
```

- One workflow (`leyyoSaga`) runs every saga: the steps in order, each `run` step an activity that
  builds the command with the step's function and sends it with `@leyyo/cqrs` in the worker; a
  `waitFor` step waits for the signal of its event, at most its `timeoutMs`.
- A runtime failure (`sagas.isRetryable` or the step's `isRetryable`) is tried again by Temporal
  with the step's `retry` (the `SagaSettings` retry by default) and `timeoutMs` (one minute by
  default); a refusal is not. After a failure the completed steps are undone in reverse order, the
  failed one too when it failed at runtime; a compensation that keeps failing leaves the run
  `failed` with `compensationError`.
- A saga's `timeoutMs` ends the run with `leyyo.flow.saga.SagaTimeoutError`, a wait's with
  `leyyo.flow.saga.SagaWaitTimeoutError`; errors keep the FQN of their class (`name`).
- A start with the id of a run answers that run; the step key of a command is
  `{runId}.{step}` (`.compensate` for its compensation), its `attempt` Temporal's.
- The end of a run calls `onEnd` with the topic of its end; there is no outbox on Temporal, so the
  application publishes it.
- Unlike the entity store: a signal names the run (`signal(id, event, data)`), there is no
  `recover` (Temporal resumes the workflows), and `retryCompensation` and `close` are not there yet.

Local server: the container `my-temporal` (`FLOW_TEMPORAL_ADDRESS=127.0.0.1:17233`); the tests are
skipped without the variable.
