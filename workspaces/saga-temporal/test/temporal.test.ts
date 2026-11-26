import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import {
  ConflictError,
  defineNamespace,
  Field,
  getFqn,
  ServiceUnavailableError,
  type DeveloperError,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { Command, CommandDto, CommandHandler, type CommandExecutor } from '@leyyo/cqrs';
import { sagas } from '@leyyo/flow-saga';
import { temporalSagas, type TemporalSagaRun } from '@leyyo/flow-saga-temporal';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, type Worker } from '@temporalio/worker';

// The shop runs its order sagas on Temporal: the same steps as on the entity store.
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

@Command()
class Reserve extends CommandDto<string> {
  @Field('string') orderId!: string;
  @Field('string') key!: string;
}
@Command()
class Release extends CommandDto {
  @Field('string') reservationId!: string;
}
@Command()
class Pay extends CommandDto<string> {
  @Field('string') orderId!: string;
  @Field('number') attempt!: number;
}
@Command()
class Refund extends CommandDto {
  @Field('string') paymentId!: string;
}
@Command()
class Dispatch extends CommandDto<string> {
  @Field('string') orderId!: string;
}

@CommandHandler(Reserve)
class ReserveHandler implements CommandExecutor<Reserve> {
  execute(c: Reserve): string {
    script.calls.push(`reserve ${c.orderId} ${c.key.endsWith('.reserve') ? 'keyed' : c.key}`);
    return `res-${c.orderId}`;
  }
}
@CommandHandler(Release)
class ReleaseHandler implements CommandExecutor<Release> {
  execute(c: Release): void {
    script.calls.push(`release ${c.reservationId}`);
  }
}
@CommandHandler(Pay)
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
@CommandHandler(Refund)
class RefundHandler implements CommandExecutor<Refund> {
  execute(c: Refund): void {
    script.calls.push(`refund ${c.paymentId}`);
    if (script.refund === 'down') {
      throw new ServiceUnavailableError('refunds down');
    }
  }
}
@CommandHandler(Dispatch)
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
const order = (): string => `o-${randomUUID().slice(0, 8)}`;
const reset = (): void => {
  Object.assign(script, { charge: 'ok', refund: 'ok', flakyLeft: 0, endFails: false, calls: [] });
};

describe.skipIf(address === undefined)('sagas on Temporal (FLOW_TEMPORAL_ADDRESS)', () => {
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
});
