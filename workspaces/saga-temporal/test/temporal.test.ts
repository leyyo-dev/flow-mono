import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import {
  ConflictError,
  defineNamespace,
  Field,
  getFqn,
  metricFactory,
  ServiceUnavailableError,
  type DeveloperError,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { CqrsCommand, CommandDto, CqrsCommandHandler, type CommandExecutor } from '@leyyo/cqrs';
import { sagaMetrics, SagaRunNotFailedError, sagas } from '@leyyo/flow-saga';
import {
  ReplyNotTakenError,
  temporalSagas,
  WorkflowClosedError,
  type TemporalSagaRun,
} from '@leyyo/flow-saga-temporal';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, type Worker } from '@temporalio/worker';
import { vitestKit } from '@leyyo/test/vitest';

// The shop runs its order sagas on Temporal: the same steps as on the record store.
const address = process.env['FLOW_TEMPORAL_ADDRESS'];
const namespace = process.env['FLOW_TEMPORAL_NAMESPACE'] ?? 'default';
const FQN = defineNamespace('velo.shop');
const ends: [string, string][] = [];
const script = {
  charge: 'ok' as 'ok' | 'refuse' | 'flaky' | 'slow',
  refund: 'ok' as 'ok' | 'down',
  flakyLeft: 0,
  endFails: false,
  calls: [] as string[],
};

@CqrsCommand()
class Reserve extends CommandDto<string> {
  @Field('string')
  orderId!: string;
  @Field('string')
  key!: string;
}
@CqrsCommand()
class Release extends CommandDto {
  @Field('string')
  reservationId!: string;
}
@CqrsCommand()
class Pay extends CommandDto<string> {
  @Field('string')
  orderId!: string;
  @Field('number')
  attempt!: number;
}
@CqrsCommand()
class Refund extends CommandDto {
  @Field('string')
  paymentId!: string;
}
@CqrsCommand()
class Dispatch extends CommandDto<string> {
  @Field('string')
  orderId!: string;
}

@CqrsCommandHandler(Reserve)
class ReserveHandler implements CommandExecutor<Reserve> {
  execute(c: Reserve): string {
    script.calls.push(`reserve ${c.orderId} ${c.key.endsWith('.reserve') ? 'keyed' : c.key}`);
    return `res-${c.orderId}`;
  }
}
@CqrsCommandHandler(Release)
class ReleaseHandler implements CommandExecutor<Release> {
  execute(c: Release): void {
    script.calls.push(`release ${c.reservationId}`);
  }
}
@CqrsCommandHandler(Pay)
class PayHandler implements CommandExecutor<Pay> {
  async execute(c: Pay): Promise<string> {
    script.calls.push(`pay ${c.orderId} try ${String(c.attempt)}`);
    if (script.charge === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    if (script.charge === 'refuse') {
      throw new ConflictError('The card was declined', { orderId: c.orderId });
    }
    if (script.charge === 'flaky' && script.flakyLeft-- > 0) {
      throw new ServiceUnavailableError('payments busy');
    }
    return `pay-${c.orderId}`;
  }
}
@CqrsCommandHandler(Refund)
class RefundHandler implements CommandExecutor<Refund> {
  execute(c: Refund): void {
    script.calls.push(`refund ${c.paymentId}`);
    if (script.refund === 'down') {
      throw new ServiceUnavailableError('refunds down');
    }
  }
}
@CqrsCommandHandler(Dispatch)
class DispatchHandler implements CommandExecutor<Dispatch> {
  execute(c: Dispatch): string {
    script.calls.push(`dispatch ${c.orderId}`);
    return `ship-${c.orderId}`;
  }
}

interface Order {
  readonly orderId: string;
}
const retry = { times: 2, delayMs: 10, maxDelayMs: 20 };
const reserve = {
  name: 'reserve',
  retry,
  run: (d: Order, ctx: { key: string }) =>
    Object.assign(new Reserve(), { orderId: d.orderId, key: ctx.key }),
  compensate: (_d: Order, results: Readonly<Record<string, unknown>>) =>
    Object.assign(new Release(), { reservationId: results['reserve'] as string }),
};
const pay = {
  name: 'pay',
  retry,
  run: (d: Order, ctx: { attempt: number }) =>
    Object.assign(new Pay(), { orderId: d.orderId, attempt: ctx.attempt }),
  compensate: (_d: Order, results: Readonly<Record<string, unknown>>) =>
    Object.assign(new Refund(), { paymentId: (results['pay'] as string | undefined) ?? 'none' }),
};
const dispatch = {
  name: 'dispatch',
  retry,
  run: (d: Order) => Object.assign(new Dispatch(), { orderId: d.orderId }),
};
const placeOrder = sagas.define<Order>({
  fqn: FQN.of('PlaceOrder'),
  steps: [reserve, pay, dispatch],
});
const transferOrder = sagas.define<Order>({
  fqn: FQN.of('TransferOrder'),
  steps: [
    reserve,
    {
      name: 'paid',
      waitFor: { event: 'velo.payments.received', key: (d) => d.orderId, timeoutMs: 1500 },
    },
    dispatch,
  ],
});
const timedOrder = sagas.define<Order>({
  fqn: FQN.of('TimedOrder'),
  steps: [reserve, { ...pay, timeoutMs: 300, retry: { times: 0, delayMs: 10, maxDelayMs: 10 } }],
});
const queuedOrder = sagas.define<Order>({
  fqn: FQN.of('QueuedOrder'),
  steps: [reserve, { ...pay, awaitReply: { timeoutMs: 10_000 } }, dispatch],
});
const slowOrder = sagas.define<Order>({
  fqn: FQN.of('SlowOrder'),
  timeoutMs: 1500,
  steps: [
    reserve,
    pay,
    { name: 'paid', waitFor: { event: 'velo.payments.received', key: (d) => d.orderId } },
  ],
});

let worker: Worker | undefined;
let running: Promise<void> | undefined;
let connection: Connection | undefined;
let native: NativeConnection | undefined;
const lifecycle = testTool.lifecycle([
  ReserveHandler,
  ReleaseHandler,
  PayHandler,
  RefundHandler,
  DispatchHandler,
] as never[]);
/** How many runs took the reply; 0 when none waits yet (the reply queue would try again). */
async function orZero(work: Promise<number>): Promise<number> {
  try {
    return await work;
  } catch (e) {
    if (e instanceof ReplyNotTakenError) {
      return 0;
    }
    throw e;
  }
}
const order = (): string => `o-${randomUUID().slice(0, 8)}`;
const reset = (): void => {
  Object.assign(script, { charge: 'ok', refund: 'ok', flakyLeft: 0, endFails: false, calls: [] });
};

describe.skipIf(address === undefined)('sagas on Temporal (FLOW_TEMPORAL_ADDRESS)', () => {
  vitestKit.useRealRun({
    package: '@leyyo/flow-saga-temporal',
    target: 'Temporal development server (temporalio/temporal:latest)',
    kind: 'container',
  });
  beforeAll(async () => {
    await lifecycle.start();
    connection = await Connection.connect({ address: address ?? '' });
    native = await NativeConnection.connect({ address: address ?? '' });
    const taskQueue = `leyyo-sagas-test-${randomUUID()}`;
    temporalSagas.use({
      client: new Client({ connection, namespace }),
      taskQueue,
      onEnd: (topic, run) => {
        if (script.endFails) {
          return Promise.reject(new ServiceUnavailableError('broker down'));
        }
        ends.push([topic, run.id]);
        return Promise.resolve();
      },
    });
    worker = await temporalSagas.worker({ connection: native, taskQueue, namespace });
    running = worker.run();
  }, 120_000);

  afterAll(async () => {
    worker?.shutdown();
    await running;
    await native?.close();
    await connection?.close();
    await lifecycle.stop();
  });

  test('[flow-t174] a run completes on Temporal with the results of its steps and its end event', async () => {
    reset();
    const id = order();
    await temporalSagas.start(placeOrder, { orderId: id }, { id });
    await temporalSagas.start(placeOrder, { orderId: id }, { id });
    const run: TemporalSagaRun = await temporalSagas.result(id);
    assert.deepEqual(
      [run.status, run.results, script.calls],
      [
        'completed',
        { reserve: `res-${id}`, pay: `pay-${id}`, dispatch: `ship-${id}` },
        [`reserve ${id} keyed`, `pay ${id} try 1`, `dispatch ${id}`],
      ],
    );
    assert.deepEqual(ends.at(-1), ['velo.shop.place-order.completed', id]);
  }, 60_000);

  test('[flow-t175] a runtime failure is tried again by Temporal; a refusal undoes the completed steps', async () => {
    reset();
    script.charge = 'flaky';
    script.flakyLeft = 1;
    const flaky = order();
    await temporalSagas.start(placeOrder, { orderId: flaky }, { id: flaky });
    assert.equal((await temporalSagas.result(flaky)).status, 'completed');
    assert.ok(script.calls.includes(`pay ${flaky} try 2`));
    reset();
    script.charge = 'refuse';
    const refused = order();
    await temporalSagas.start(placeOrder, { orderId: refused }, { id: refused });
    const run = await temporalSagas.result(refused);
    assert.deepEqual(
      [run.status, run.error?.name, run.error?.step, script.calls.slice(-1)],
      ['compensated', getFqn(ConflictError), 'pay', [`release res-${refused}`]],
    );
  }, 60_000);

  test('[flow-t176] a run waits for its event and goes on with it, or undoes its steps when the wait times out', async () => {
    reset();
    const id = order();
    await temporalSagas.start(transferOrder, { orderId: id }, { id });
    let state = await temporalSagas.find(id);
    for (let i = 0; i < 50 && state.status !== 'waiting'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      state = await temporalSagas.find(id);
    }
    assert.deepEqual(state.waiting, { event: 'velo.payments.received', key: id });
    await temporalSagas.signal(id, 'velo.payments.received', id, { amount: 90 });
    const run = await temporalSagas.result(id);
    assert.deepEqual([run.status, run.results['paid']], ['completed', { amount: 90 }]);
    const late = order();
    await temporalSagas.start(transferOrder, { orderId: late }, { id: late });
    const lapsed = await temporalSagas.result(late);
    assert.deepEqual(
      [lapsed.status, lapsed.error?.name, script.calls.at(-1)],
      ['compensated', 'leyyo.flow.saga.SagaWaitTimeoutError', `release res-${late}`],
    );
  }, 60_000);

  test('[flow-t177] a saga past its time is undone; a compensation that keeps failing leaves it failed', async () => {
    reset();
    script.refund = 'down';
    const id = order();
    await temporalSagas.start(slowOrder, { orderId: id }, { id });
    const run = await temporalSagas.result(id);
    assert.deepEqual(
      [run.status, run.error?.name, run.compensationError?.step, run.compensationError?.name],
      ['failed', 'leyyo.flow.saga.SagaTimeoutError', 'pay', getFqn(ServiceUnavailableError)],
    );
    assert.deepEqual(ends.at(-1), ['velo.shop.slow-order.failed', id]);
  }, 60_000);

  test('[flow-t186] a start with the id of an ended run answers it and does nothing again; another saga is refused', async () => {
    reset();
    const id = order();
    await temporalSagas.start(placeOrder, { orderId: id }, { id });
    await temporalSagas.result(id);
    const calls = script.calls.length;
    const again = await temporalSagas.start(placeOrder, { orderId: id }, { id });
    assert.deepEqual([again.status, script.calls.length], ['completed', calls]);
    const taken = await testTool.rejectionOf(
      temporalSagas.start(transferOrder, { orderId: id }, { id }),
    );
    assert.equal((taken as DeveloperError).code, 'leyyo.flow.temporal.id-taken');
  }, 60_000);

  test('[flow-t187] an event sent before its wait is kept, a wrong key is not taken; a slow try is SagaStepTimeoutError', async () => {
    reset();
    const id = order();
    await temporalSagas.start(transferOrder, { orderId: id }, { id });
    await temporalSagas.signal(id, 'velo.payments.received', 'another-order', { amount: 1 });
    await temporalSagas.signal(id, 'velo.payments.received', id, { amount: 70 });
    const run = await temporalSagas.result(id);
    assert.deepEqual([run.status, run.results['paid']], ['completed', { amount: 70 }]);
    script.charge = 'slow';
    const slow = order();
    await temporalSagas.start(timedOrder, { orderId: slow }, { id: slow });
    const timed = await temporalSagas.result(slow);
    assert.deepEqual(
      [timed.status, timed.error?.name, timed.error?.step],
      ['compensated', 'leyyo.flow.saga.SagaStepTimeoutError', 'pay'],
    );
  }, 60_000);

  test('[flow-t188] an end handler that keeps failing is given up after its tries; the run still ends', async () => {
    reset();
    script.endFails = true;
    const id = order();
    await temporalSagas.start(placeOrder, { orderId: id }, { id });
    const run = await temporalSagas.result(id);
    assert.equal(run.status, 'completed');
    assert.notDeepEqual(ends.at(-1), ['velo.shop.place-order.completed', id]);
  }, 60_000);

  test('[flow-t189] a failed run stays open until a person tries its compensation again or closes it', async () => {
    reset();
    script.refund = 'down';
    const id = order();
    await temporalSagas.start(slowOrder, { orderId: id }, { id });
    assert.equal((await temporalSagas.result(id)).status, 'failed');
    assert.equal((await temporalSagas.retryCompensation(id)).status, 'failed');
    script.refund = 'ok';
    const undone = await temporalSagas.retryCompensation(id);
    assert.deepEqual(
      [undone.status, undone.compensationError, script.calls.slice(-2)],
      ['compensated', undefined, [`refund pay-${id}`, `release res-${id}`]],
    );
    const again = await testTool.rejectionOf(temporalSagas.retryCompensation(id));
    assert.ok(again instanceof SagaRunNotFailedError);
    script.refund = 'down';
    const other = order();
    await temporalSagas.start(slowOrder, { orderId: other }, { id: other });
    await temporalSagas.result(other);
    const closed = await temporalSagas.close(other, 'refunded by hand');
    assert.deepEqual(
      [closed.status, closed.closeNote, closed.closedAt !== undefined],
      ['failed', 'refunded by hand', true],
    );
    const late = await testTool.rejectionOf(temporalSagas.close(other));
    assert.deepEqual(
      [late instanceof SagaRunNotFailedError, (late as SagaRunNotFailedError).params['status']],
      [true, 'closed'],
    );
  }, 60_000);

  test('[flow-t190] the runs on Temporal are counted by the saga metrics', async () => {
    reset();
    const counted: [string, unknown][] = [];
    metricFactory.$testReset();
    metricFactory.use({
      createCounter: (spec) => ({ inc: (labels) => void counted.push([spec.name, labels]) }),
      createHistogram: (spec) => ({ observe: (labels) => void counted.push([spec.name, labels]) }),
      createGauge: () => ({ inc: () => undefined, dec: () => undefined, set: () => undefined }),
    });
    sagaMetrics.$testReset();
    try {
      const id = order();
      await temporalSagas.start(placeOrder, { orderId: id }, { id });
      await temporalSagas.result(id);
      for (
        let i = 0;
        i < 50 && counted.filter(([name]) => name.startsWith('saga_')).length < 2;
        i++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      metricFactory.$testReset();
      sagaMetrics.$testReset();
    }
    const labels = { saga: FQN.of('PlaceOrder').toString(), status: 'completed' };
    assert.deepEqual(
      counted.filter(([name]) => name.startsWith('saga_')),
      [
        ['saga_runs_total', labels],
        ['saga_run_duration_seconds', labels],
      ],
    );
  }, 60_000);

  test('[flow-t191] after prepare, an event with its key finds the runs that wait for it', async () => {
    reset();
    const unprepared = await testTool.rejectionOf(
      temporalSagas.signalWaiting('velo.payments.received', 'x'),
    );
    assert.equal((unprepared as DeveloperError).code, 'leyyo.flow.temporal.not-prepared');
    await temporalSagas.prepare();
    const id = order();
    await temporalSagas.start(transferOrder, { orderId: id }, { id });
    let found = 0;
    // Temporal's visibility follows the waits a moment later.
    for (let i = 0; i < 100 && found === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      found = await temporalSagas.signalWaiting('velo.payments.received', id, { amount: 55 });
    }
    const run = await temporalSagas.result(id);
    assert.deepEqual([found, run.status, run.results['paid']], [1, 'completed', { amount: 55 }]);
  }, 60_000);

  test('[flow-t192] a run whose workflow Temporal closed is answered as failed with WorkflowClosedError', async () => {
    reset();
    const id = order();
    await temporalSagas.start(transferOrder, { orderId: id }, { id });
    assert.ok(connection !== undefined);
    await new Client({ connection, namespace }).workflow.getHandle(id).terminate('by hand');
    const again = await temporalSagas.start(transferOrder, { orderId: id }, { id });
    assert.deepEqual([again.status, again.error?.name], ['failed', getFqn(WorkflowClosedError)]);
    assert.equal((await temporalSagas.result(id)).status, 'failed');
    const retried = await testTool.rejectionOf(temporalSagas.retryCompensation(id));
    assert.equal((retried as SagaRunNotFailedError).params['status'], 'terminated');
  }, 60_000);

  test('[flow-t193] a step waits for the reply of its queued command; a refused reply undoes the steps before', async () => {
    reset();
    await temporalSagas.prepare();
    const id = order();
    await temporalSagas.start(queuedOrder, { orderId: id }, { id });
    let found = 0;
    for (let i = 0; i < 100 && found === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      found = await orZero(temporalSagas.reply({ jobId: `pay-${id}`, result: 'payment-9' }));
    }
    const run = await temporalSagas.result(id);
    assert.deepEqual([run.status, run.results['pay']], ['completed', 'payment-9']);
    const refused = order();
    await temporalSagas.start(queuedOrder, { orderId: refused }, { id: refused });
    found = 0;
    for (let i = 0; i < 100 && found === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      found = await orZero(
        temporalSagas.reply({
          jobId: `pay-${refused}`,
          error: { name: 'velo.payments.CardDeclinedError', message: 'declined' },
        }),
      );
    }
    const undone = await temporalSagas.result(refused);
    assert.deepEqual(
      [undone.status, undone.error?.name, script.calls.at(-1)],
      ['compensated', 'velo.payments.CardDeclinedError', `release res-${refused}`],
    );
  }, 60_000);
});
