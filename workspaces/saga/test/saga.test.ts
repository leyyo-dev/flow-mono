import { afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  ConflictError,
  DeveloperError,
  Field,
  findByFqn,
  ServiceUnavailableError,
  settings,
  ValidationError,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { Command, CommandDto, CommandHandler, commands, type CommandExecutor } from '@leyyo/cqrs';
import { entityStores, repositories, type OutboxEvent } from '@leyyo/entity';
import { MemoryEntityStore } from '@leyyo/entity/testing';
import { FlowHost, FlowSettings } from '@leyyo/flow';
import { SagaHost, SagaSettings, sagas, SagaStepTimeoutError, type Saga } from '@leyyo/flow-saga';

// The commands of the services a placed order goes through.
@Command()
class ReserveStock extends CommandDto<string> {
  @Field('string') orderId!: string;
  @Field('string') key!: string;
}
@Command()
class ReleaseStock extends CommandDto {
  @Field('string') reservationId!: string;
}
@Command()
class NotifyCustomer extends CommandDto {
  @Field('string') orderId!: string;
}
@Command()
class Charge extends CommandDto<string> {
  @Field('string') orderId!: string;
  @Field('number') amount!: number;
  @Field('string') runId!: string;
  @Field('string') key!: string;
  @Field('number') attempt!: number;
}
@Command()
class Refund extends CommandDto {
  @Field('string') paymentId!: string;
}
@Command()
class Ship extends CommandDto<string> {
  @Field('string') orderId!: string;
}

/** What the handlers do in a test, and what they were called with. */
const script = {
  charge: 'ok' as 'ok' | 'refuse' | 'down' | 'flaky' | 'steal' | 'slow',
  refund: 'ok' as 'ok' | 'down',
  ship: 'ok' as 'ok' | 'refuse',
  calls: [] as string[],
  attempts: [] as [number, string][],
  flakyLeft: 0,
};

@CommandHandler(ReserveStock)
class ReserveStockHandler implements CommandExecutor<ReserveStock> {
  execute(c: ReserveStock): string {
    script.calls.push(`reserve ${c.orderId}`);
    return `res-${c.orderId}`;
  }
}
@CommandHandler(ReleaseStock)
class ReleaseStockHandler implements CommandExecutor<ReleaseStock> {
  execute(c: ReleaseStock): void {
    script.calls.push(`release ${c.reservationId}`);
  }
}
@CommandHandler(NotifyCustomer)
class NotifyCustomerHandler implements CommandExecutor<NotifyCustomer> {
  execute(c: NotifyCustomer): void {
    script.calls.push(`notify ${c.orderId}`);
  }
}
@CommandHandler(Charge)
class ChargeHandler implements CommandExecutor<Charge> {
  async execute(c: Charge): Promise<string> {
    script.calls.push(`charge ${c.orderId}`);
    script.attempts.push([c.attempt, c.key]);
    switch (script.charge) {
      case 'refuse':
        throw new ConflictError('The card was declined', { orderId: c.orderId });
      case 'down':
        throw new ServiceUnavailableError('payments down');
      case 'flaky':
        if (script.flakyLeft-- > 0) {
          throw new ServiceUnavailableError('payments busy');
        }
        break;
      case 'steal':
        // Another pod took the run over meanwhile (its lease ran out).
        await sagas.runs.update(c.runId, { owner: 'other-pod' });
        break;
      case 'slow':
        if (c.attempt === 1) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        break;
      case 'ok':
        break;
    }
    return `pay-${c.orderId}`;
  }
}
@CommandHandler(Refund)
class RefundHandler implements CommandExecutor<Refund> {
  execute(c: Refund): void {
    script.calls.push(`refund ${c.paymentId}`);
    if (script.refund === 'down') {
      throw new ServiceUnavailableError('payments down');
    }
  }
}
@CommandHandler(Ship)
class ShipHandler implements CommandExecutor<Ship> {
  execute(c: Ship): string {
    script.calls.push(`ship ${c.orderId}`);
    if (script.ship === 'refuse') {
      throw new ConflictError('No carrier takes the parcel', { orderId: c.orderId });
    }
    return `ship-${c.orderId}`;
  }
}

const HANDLERS = [
  ReserveStockHandler,
  ReleaseStockHandler,
  NotifyCustomerHandler,
  ChargeHandler,
  RefundHandler,
  ShipHandler,
];

interface PlaceOrderData {
  readonly orderId: string;
  readonly amount: number;
}

const FQN = 'velo.sales.PlaceOrder';

/** The saga of the tests: reserve (undone), notify (not undone), charge (undone), ship. */
function definePlaceOrder(timeoutMs?: number): Saga<PlaceOrderData> {
  return sagas.define<PlaceOrderData>({
    fqn: FQN,
    steps: [
      {
        name: 'reserve-stock',
        run: (data, ctx) =>
          Object.assign(new ReserveStock(), { orderId: data.orderId, key: ctx.key }),
        compensate: (_, results) =>
          Object.assign(new ReleaseStock(), {
            reservationId: results['reserve-stock'] as string,
          }),
      },
      {
        name: 'notify-customer',
        run: (data) => Object.assign(new NotifyCustomer(), { orderId: data.orderId }),
      },
      {
        name: 'charge',
        run: (data, ctx) =>
          Object.assign(new Charge(), {
            orderId: data.orderId,
            amount: data.amount,
            runId: ctx.runId,
            key: ctx.key,
            attempt: ctx.attempt,
          }),
        compensate: (data, results) =>
          Object.assign(new Refund(), {
            paymentId: (results['charge'] as string | undefined) ?? `pay-${data.orderId}`,
          }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      },
      {
        name: 'ship',
        run: (data) => Object.assign(new Ship(), { orderId: data.orderId }),
      },
    ],
  });
}

/** The events waiting in the outbox, oldest first. */
async function outbox(): Promise<OutboxEvent[]> {
  const records = await entityStores
    .get()
    .collection('outbox')
    .find({ orderBy: [{ path: 'createdAt', direction: 'asc' }], isConsistent: true });
  return records.map((r) => r.value as unknown as OutboxEvent);
}

async function clearOutbox(): Promise<void> {
  const col = entityStores.get().collection('outbox');
  for (const r of await col.find({ isConsistent: true })) {
    await col.remove(r.key);
  }
}

/** Runs the work with the handlers mounted. */
async function withHandlers(
  work: () => Promise<void>,
  more: readonly (abstract new () => object)[] = [],
): Promise<void> {
  const lifecycle = testTool.lifecycle([...HANDLERS, ...more] as never[]);
  await lifecycle.start();
  try {
    await work();
  } finally {
    await lifecycle.stop();
  }
}

/** A run left by a pod that died at the given step, its lease over. */
async function crashed(id: string, step: number): Promise<void> {
  const results: Record<string, unknown> = { 'reserve-stock': 'res-o9', 'notify-customer': null };
  await sagas.runs.insert({
    id,
    saga: FQN,
    status: 'running',
    step,
    steps: ['reserve-stock', 'notify-customer', 'charge', 'ship'],
    data: { orderId: 'o9', amount: 30 },
    results: Object.fromEntries(Object.entries(results).slice(0, step)),
    attempts: 1,
    owner: 'dead-pod',
    leaseUntil: new Date(Date.now() - 1000).toISOString(),
  });
}

beforeAll(async () => {
  await MemoryEntityStore.create().attach().connect();
});

afterEach(async () => {
  commands.$testReset();
  sagas.$testReset();
  repositories.$testReset();
  settings.$testReset();
  Object.assign(script, {
    charge: 'ok',
    refund: 'ok',
    ship: 'ok',
    calls: [],
    attempts: [],
    flakyLeft: 0,
  });
  await clearOutbox();
});

/** Fast retries for the tests. */
function fastRetries(): void {
  // Loaded first: a later first read would load the files over the values of the test.
  settings.load();
  settings.$testSet(SagaSettings, { retryTimes: 3, retryDelayMs: 1, retryMaxDelayMs: 5 });
}

describe('runs to the end', () => {
  test('[saga-t14] every step succeeds: completed, the results kept, the completed event in the outbox', async () => {
    const saga = definePlaceOrder();
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o1', amount: 30 });
      assert.equal(run.status, 'completed');
      testMatch.same(run.results, {
        'reserve-stock': 'res-o1',
        'notify-customer': null,
        charge: 'pay-o1',
        ship: 'ship-o1',
      });
      assert.equal(run.step, 4);
      assert.equal(run.owner, undefined);
      assert.equal(run.leaseUntil, undefined);
      assert.ok(run.finishedAt !== undefined);
      testMatch.same(script.calls, ['reserve o1', 'notify o1', 'charge o1', 'ship o1']);
      testMatch.same(script.attempts, [[1, `${run.id}.charge`]]);
      const events = await outbox();
      assert.equal(events.length, 1);
      testMatch.like(events[0], {
        topic: 'velo.sales.place-order.completed',
        data: { saga: FQN, id: run.id, status: 'completed', results: run.results },
      });
      testMatch.same(saga.topics, {
        completed: 'velo.sales.place-order.completed',
        compensated: 'velo.sales.place-order.compensated',
        failed: 'velo.sales.place-order.failed',
      });
      testMatch.like(await saga.find(run.id), { status: 'completed', _revision: run._revision });
    });
  });

  test('[saga-t15] a start with an id used before answers that run and starts nothing', async () => {
    const saga = definePlaceOrder();
    await withHandlers(async () => {
      const first = await saga.start({ orderId: 'o2', amount: 30 }, { id: 'order-o2' });
      const again = await saga.start({ orderId: 'o2', amount: 30 }, { id: 'order-o2' });
      assert.equal(first.id, 'order-o2');
      assert.equal(again._revision, first._revision);
      assert.equal(script.calls.filter((c) => c === 'reserve o2').length, 1);
      const other = sagas.define<PlaceOrderData>({
        fqn: 'velo.sales.CancelOrder',
        steps: [
          { name: 'ship', run: (data) => Object.assign(new Ship(), { orderId: data.orderId }) },
        ],
      });
      const error = await testTool.rejectionOf(
        other.start({ orderId: 'o2', amount: 1 }, { id: 'order-o2' }),
      );
      assert.equal((error as DeveloperError).code, 'leyyo.flow.saga.id-taken');
      assert.equal(await other.find('order-o2'), undefined);
    });
  });
});

describe('compensation', () => {
  test('[saga-t16] a refusal of the last step undoes the completed steps in reverse order, skipping one without compensate', async () => {
    script.ship = 'refuse';
    const saga = definePlaceOrder();
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o3', amount: 30 });
      assert.equal(run.status, 'compensated');
      testMatch.same(script.calls, [
        'reserve o3',
        'notify o3',
        'charge o3',
        'ship o3',
        'refund pay-o3',
        'release res-o3',
      ]);
      testMatch.like(run.error, { step: 'ship', name: 'leyyo.core.ConflictError' });
      assert.equal(run.step, -1);
      const events = await outbox();
      testMatch.same(
        events.map((e) => e.topic),
        ['velo.sales.place-order.compensated'],
      );
      testMatch.like(events[0]?.data, { status: 'compensated', error: { step: 'ship' } });
    });
  });

  test('[saga-t17] a refused step is not undone itself; only the steps before it are', async () => {
    script.charge = 'refuse';
    const saga = definePlaceOrder();
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o4', amount: 30 });
      assert.equal(run.status, 'compensated');
      testMatch.same(script.calls, ['reserve o4', 'notify o4', 'charge o4', 'release res-o4']);
    });
  });

  test('[saga-t18] a step that keeps failing at runtime is tried again, then undone with the steps before it', async () => {
    fastRetries();
    script.charge = 'down';
    const saga = definePlaceOrder();
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o5', amount: 30 });
      assert.equal(run.status, 'compensated');
      // 1 try and 3 more, then its unknown effect is undone too.
      assert.equal(script.calls.filter((c) => c === 'charge o5').length, 4);
      testMatch.same(script.calls.slice(-2), ['refund pay-o5', 'release res-o5']);
      testMatch.like(run.error, { step: 'charge', name: 'leyyo.core.ServiceUnavailableError' });
    });
  });

  test('[saga-t19] a compensation that keeps failing leaves the run failed, logged, with the failed event', async () => {
    fastRetries();
    script.ship = 'refuse';
    script.refund = 'down';
    const saga = definePlaceOrder();
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o6', amount: 30 });
      assert.equal(run.status, 'failed');
      assert.equal(script.calls.filter((c) => c === 'refund pay-o6').length, 4);
      // It stops there: the steps before are left for a person.
      assert.ok(!script.calls.includes('release res-o6'));
      testMatch.like(run.compensationError, {
        step: 'charge',
        name: 'leyyo.core.ServiceUnavailableError',
      });
      assert.equal(run.step, 2);
      const events = await outbox();
      testMatch.same(
        events.map((e) => e.topic),
        ['velo.sales.place-order.failed'],
      );
      const { items } = await sagas.runs.list(
        { where: [{ name: 'status', op: 'eq', values: ['failed'] }] },
        { isConsistent: true },
      );
      assert.ok(items.some((r) => r.id === run.id));
    });
  });
  test('[saga-t35] a run keeps the FQN of the error class, which findByFqn revives', async () => {
    script.charge = 'refuse';
    const saga = definePlaceOrder();
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o11', amount: 30 });
      assert.equal(run.status, 'compensated');
      testMatch.like(run.error, {
        step: 'charge',
        name: 'leyyo.core.ConflictError',
        message: 'The card was declined',
      });
      assert.equal(findByFqn(run.error?.name ?? ''), ConflictError);
    });
  });

  test('[saga-t36] an error class without an FQN keeps its class name, a thrown value its typeof', async () => {
    fastRetries();
    const thrown: unknown[] = [new TypeError('socket hang up'), 'boom'];
    for (const [index, value] of thrown.entries()) {
      sagas.$testReset();
      const saga = sagas.define<PlaceOrderData>({
        fqn: FQN,
        steps: [
          {
            name: 'throw',
            run: () => {
              throw value;
            },
          },
        ],
      });
      await withHandlers(async () => {
        const run = await saga.start({ orderId: `o12-${String(index)}`, amount: 30 });
        assert.equal(run.status, 'compensated');
        testMatch.like(run.error, { step: 'throw', name: index === 0 ? 'TypeError' : 'string' });
      });
    }
  });
});

describe('runtime failures', () => {
  test('[saga-t20] a runtime failure succeeds on a later try with the same key', async () => {
    fastRetries();
    script.charge = 'flaky';
    script.flakyLeft = 2;
    const saga = definePlaceOrder();
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o7', amount: 30 });
      assert.equal(run.status, 'completed');
      testMatch.same(script.attempts, [
        [1, `${run.id}.charge`],
        [2, `${run.id}.charge`],
        [3, `${run.id}.charge`],
      ]);
    });
  });

  test('[saga-t21] a try slower than timeoutMs is a runtime failure, tried again', async () => {
    fastRetries();
    script.charge = 'slow';
    const saga = definePlaceOrder(50);
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o8', amount: 30 });
      assert.equal(run.status, 'completed');
      assert.equal(script.attempts.length, 2);
    });
  });

  test('[saga-t22] errors are told apart: 4xx refuses (408, 429 retried), developer errors refuse, the rest is retried', () => {
    assert.equal(sagas.isRetryable(new ConflictError('x')), false);
    assert.equal(sagas.isRetryable(new ValidationError('x')), false);
    assert.equal(sagas.isRetryable(new DeveloperError('leyyo.test.x')), false);
    assert.equal(sagas.isRetryable(new ServiceUnavailableError('x')), true);
    assert.equal(sagas.isRetryable(new SagaStepTimeoutError({ step: 'x' })), true);
    assert.equal(sagas.isRetryable(new TypeError('socket hang up')), true);
  });
});

describe('takeover and recovery', () => {
  test('[saga-t23] a run whose driver died is taken over by the recovery and finishes', async () => {
    definePlaceOrder();
    await withHandlers(async () => {
      await crashed('crash-1', 2);
      assert.equal(await sagas.recover(), 1);
      const run = await sagas.runs.get('crash-1');
      assert.equal(run.status, 'completed');
      // The steps before the crash are not run again.
      testMatch.same(script.calls, ['charge o9', 'ship o9']);
      // The tries of the step go on counting.
      testMatch.same(script.attempts, [[2, 'crash-1.charge']]);
      assert.equal(await sagas.recover(), 0);
    });
  });

  test('[saga-t24] FlowHost of @leyyo/flow recovers the runs when the application is ready', async () => {
    settings.load();
    settings.$testSet(FlowSettings, { intervalMs: 20 });
    definePlaceOrder();
    await crashed('crash-2', 3);
    await withHandlers(async () => {
      await vi.waitFor(async () => {
        assert.equal((await sagas.runs.get('crash-2')).status, 'completed');
      });
      testMatch.same(script.calls, ['ship o9']);
    }, [SagaHost, FlowHost]);
  });

  test('[saga-t25] a run with a lease still running is left to its driver', async () => {
    definePlaceOrder();
    await withHandlers(async () => {
      await crashed('crash-3', 2);
      await sagas.runs.update('crash-3', {
        leaseUntil: new Date(Date.now() + 60_000).toISOString(),
      });
      assert.equal(await sagas.recover(), 0);
      assert.equal((await sagas.runs.get('crash-3')).status, 'running');
    });
  });

  test('[saga-t26] a driver whose run was taken over stops at its next write', async () => {
    script.charge = 'steal';
    const saga = definePlaceOrder();
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o10', amount: 30 });
      assert.equal(run.status, 'running');
      assert.equal(run.owner, 'other-pod');
      assert.equal(run.step, 2);
      testMatch.same(script.calls, ['reserve o10', 'notify o10', 'charge o10']);
      testMatch.same(await outbox(), []);
    });
  });

  test('[saga-t27] a run whose saga changed its steps fails and waits for a person', async () => {
    sagas.define<PlaceOrderData>({
      fqn: FQN,
      steps: [
        { name: 'ship', run: (data) => Object.assign(new Ship(), { orderId: data.orderId }) },
      ],
    });
    await withHandlers(async () => {
      await crashed('crash-4', 2);
      assert.equal(await sagas.recover(), 1);
      const run = await sagas.runs.get('crash-4');
      assert.equal(run.status, 'failed');
      testMatch.like(run.compensationError, { name: 'leyyo.core.DeveloperError' });
      testMatch.same(script.calls, []);
    });
  });
});

describe('definitions', () => {
  test('[saga-t28] a second definition of an FQN is a developer error', () => {
    definePlaceOrder();
    assert.equal(
      testTool.codeOf(() => definePlaceOrder()),
      'leyyo.flow.saga.duplicate',
    );
    assert.ok(sagas.find(FQN) !== undefined);
    testMatch.same(sagas.fqns, [FQN]);
  });

  test('[saga-t29] wrong FQNs and steps are developer errors', () => {
    const run = (): Ship => new Ship();
    const define = (fqn: string, steps: unknown[]) => () =>
      sagas.define({ fqn, steps: steps as never[] });
    assert.equal(
      testTool.codeOf(define('leyyo.sales.PlaceOrder', [{ name: 'a', run }])),
      'leyyo.flow.saga.invalid-fqn',
    );
    assert.equal(
      testTool.codeOf(define('PlaceOrder', [{ name: 'a', run }])),
      'leyyo.flow.saga.invalid-fqn',
    );
    assert.equal(testTool.codeOf(define('velo.A', [])), 'leyyo.flow.saga.no-steps');
    assert.equal(
      testTool.codeOf(define('velo.B', [{ name: 'Bad Name', run }])),
      'leyyo.flow.saga.invalid-step',
    );
    assert.equal(
      testTool.codeOf(
        define('velo.C', [
          { name: 'a', run },
          { name: 'a', run },
        ]),
      ),
      'leyyo.flow.saga.invalid-step',
    );
    assert.equal(
      testTool.codeOf(define('velo.D', [{ name: 'a' }])),
      'leyyo.flow.saga.invalid-step',
    );
    assert.equal(
      testTool.codeOf(define('velo.E', [{ name: 'a', run, timeoutMs: 0 }])),
      'leyyo.flow.saga.invalid-step',
    );
    assert.equal(
      testTool.codeOf(define('velo.F', [{ name: 'a', run, retry: { times: -1 } }])),
      'leyyo.util.retry.invalid-options',
    );
    testMatch.same(sagas.fqns, []);
  });

  test('[saga-t37] a wrong step says which field is wrong and how to fix it', () => {
    const run = (): Ship => new Ship();
    const paramsOf = (steps: unknown[]) =>
      (
        testTool.errorOf(() =>
          sagas.define({ fqn: 'velo.G', steps: steps as never[] }),
        ) as DeveloperError
      ).params;
    const expected: [unknown[], string, string][] = [
      [[{ name: 'Bad Name', run }], 'name', 'kebab-case name'],
      [
        [
          { name: 'a', run },
          { name: 'a', run },
        ],
        'name',
        'no other step',
      ],
      [[{ name: 'a' }], 'run', 'Give run as a function'],
      [[{ name: 'a', run, compensate: 1 }], 'compensate', 'Give compensate as a function'],
      [[{ name: 'a', run, timeoutMs: 0 }], 'timeoutMs', 'whole number of milliseconds'],
      [[{ name: 'a', run, isRetryable: true }], 'isRetryable', 'Give isRetryable as a function'],
    ];
    for (const [steps, field, fix] of expected) {
      const params = paramsOf(steps);
      assert.equal(params['field'], field);
      assert.ok(String(params['fix']).includes(fix), String(params['fix']));
    }
    testMatch.same(sagas.fqns, []);
  });

  test('[saga-t30] the storage is set before the repository of the runs is made', () => {
    sagas.configure({ collection: 'order_saga_runs' });
    assert.equal(sagas.runs.storage.collection, 'order_saga_runs');
    assert.equal(
      testTool.codeOf(() => {
        sagas.configure({ collection: 'other' });
      }),
      'leyyo.flow.saga.late-configure',
    );
  });
});
