import { afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  ConflictError,
  DeveloperError,
  metricFactory,
  Field,
  findByFqn,
  getFqn,
  ServiceUnavailableError,
  settings,
  ValidationError,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  CqrsCommand,
  CommandDto,
  CqrsCommandHandler,
  cqrsCommands,
  type CommandExecutor,
} from '@leyyo/cqrs';
import { entityContext, repositories, type OutboxEvent, type Repo } from '@leyyo/entity';
import { recordStores } from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { FlowHost, FlowSettings } from '@leyyo/flow';
import {
  SagaHost,
  SagaRunNotFailedError,
  SagaSettings,
  SagaRun,
  SagaRunEntity,
  sagas,
  SagaStepTimeoutError,
  SagaTimeoutError,
  SagaWaitTimeoutError,
  type Saga,
  type SagaRunRecord,
} from '@leyyo/flow-saga';

// The commands of the services a placed order goes through.
@CqrsCommand()
class ReserveStock extends CommandDto<string> {
  @Field('string')
  orderId!: string;
  @Field('string')
  key!: string;
}
@CqrsCommand()
class ReleaseStock extends CommandDto {
  @Field('string')
  reservationId!: string;
}
@CqrsCommand()
class NotifyCustomer extends CommandDto {
  @Field('string')
  orderId!: string;
}
@CqrsCommand()
class Charge extends CommandDto<string> {
  @Field('string')
  orderId!: string;
  @Field('number')
  amount!: number;
  @Field('string')
  runId!: string;
  @Field('string')
  key!: string;
  @Field('number')
  attempt!: number;
}
@CqrsCommand()
class Refund extends CommandDto {
  @Field('string')
  paymentId!: string;
}
@CqrsCommand()
class Ship extends CommandDto<string> {
  @Field('string')
  orderId!: string;
}

/** What the handlers do in a test, and what they were called with. */
const script = {
  /** What happens while the stock is reserved. */
  onReserve: undefined as (() => Promise<void>) | undefined,
  charge: 'ok' as 'ok' | 'refuse' | 'down' | 'flaky' | 'steal' | 'slow',
  refund: 'ok' as 'ok' | 'down',
  ship: 'ok' as 'ok' | 'refuse',
  calls: [] as string[],
  attempts: [] as [number, string][],
  flakyLeft: 0,
};

@CqrsCommandHandler(ReserveStock)
class ReserveStockHandler implements CommandExecutor<ReserveStock> {
  async execute(c: ReserveStock): Promise<string> {
    script.calls.push(`reserve ${c.orderId}`);
    await script.onReserve?.();
    return `res-${c.orderId}`;
  }
}
@CqrsCommandHandler(ReleaseStock)
class ReleaseStockHandler implements CommandExecutor<ReleaseStock> {
  execute(c: ReleaseStock): void {
    script.calls.push(`release ${c.reservationId}`);
  }
}
@CqrsCommandHandler(NotifyCustomer)
class NotifyCustomerHandler implements CommandExecutor<NotifyCustomer> {
  execute(c: NotifyCustomer): void {
    script.calls.push(`notify ${c.orderId}`);
  }
}
@CqrsCommandHandler(Charge)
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
@CqrsCommandHandler(Refund)
class RefundHandler implements CommandExecutor<Refund> {
  execute(c: Refund): void {
    script.calls.push(`refund ${c.paymentId}`);
    if (script.refund === 'down') {
      throw new ServiceUnavailableError('payments down');
    }
  }
}
@CqrsCommandHandler(Ship)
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
  const records = await recordStores
    .get()
    .collection('leyyo_broker_outbox')
    .find({ orderBy: [{ path: 'createdAt', direction: 'asc' }], isConsistent: true });
  return records.map((r) => r.value as unknown as OutboxEvent);
}

async function clearOutbox(): Promise<void> {
  const col = recordStores.get().collection('leyyo_broker_outbox');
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
  await MemoryRecordStore.create().attach().connect();
});

afterEach(async () => {
  cqrsCommands.$testReset();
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

  test('[saga-t30] the run store is attached with its setup before the repository of the runs is made', () => {
    SagaRunEntity.create().configure({ collection: 'order_leyyo_saga_runs' }).attach();
    assert.equal(sagas.runs.storage.collection, 'order_leyyo_saga_runs');
    // One store, main: a second one and another name are refused.
    assert.equal(
      testTool.codeOf(() => {
        SagaRunEntity.create().configure({ collection: 'other' }).attach();
      }),
      'leyyo.flow.saga.name-taken',
    );
    assert.equal(
      testTool.codeOf(() => {
        SagaRunEntity.create('audit').configure({ store: 'audit' }).attach();
      }),
      'leyyo.flow.saga.unknown-store',
    );
    // Too late once the repository exists (reading sagas.runs above made it); the reset of the
    // sagas forgets the attached store and leaves the repository.
    sagas.$testReset();
    assert.equal(
      testTool.codeOf(() => {
        SagaRunEntity.create().configure({ collection: 'late' }).attach();
      }),
      'leyyo.flow.saga.late-attach',
    );
  });

  test('[saga-t60] the setup of the run store is configured once, before it is attached', () => {
    const setup = SagaRunEntity.create().configure({ store: 'main' });
    assert.equal(
      testTool.codeOf(() => setup.configure({ store: 'main' })),
      'leyyo.flow.saga.entity.configured',
    );
    assert.equal(
      testTool.codeOf(() => {
        SagaRunEntity.create().attach();
      }),
      'leyyo.flow.saga.entity.not-configured',
    );
  });
});

describe('waits and deadlines', () => {
  const DAY = 86_400_000;
  const scheduled: [string, string][] = [];
  const later = (ms: number): string => new Date(Date.now() + ms).toISOString();

  /** A bank transfer: the stock is reserved, the saga waits for the money, then ships. */
  function definePayByTransfer(timeoutMs?: number): Saga<PlaceOrderData> {
    sagas.use({
      delayer: {
        schedule: (runId, at) => {
          scheduled.push([runId, at]);
          return Promise.resolve();
        },
      },
    });
    return sagas.define<PlaceOrderData>({
      fqn: 'velo.sales.PayByTransfer',
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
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
          name: 'paid',
          waitFor: {
            event: 'velo.payments.transfer-received',
            key: (data) => data.orderId,
            timeoutMs: 3 * DAY,
          },
        },
        { name: 'ship', run: (data) => Object.assign(new Ship(), { orderId: data.orderId }) },
      ],
    });
  }

  afterEach(() => {
    scheduled.length = 0;
  });

  test('[saga-t38] a waiting step goes on with the data of its event as its result', async () => {
    const saga = definePayByTransfer();
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o21', amount: 900 }, { id: 'transfer-1' });
      assert.deepEqual(
        [run.status, script.calls, scheduled.length],
        ['waiting', ['reserve o21'], 1],
      );
      assert.equal(await sagas.signal('velo.payments.transfer-received', 'o99', {}), 0);
      assert.equal(await sagas.signal('velo.payments.transfer-received', 'o21', { iban: 'x' }), 1);
      const done = await saga.find('transfer-1');
      assert.deepEqual([done?.status, done?.results['paid']], ['completed', { iban: 'x' }]);
      testMatch.same(script.calls, ['reserve o21', 'ship o21']);
    });
  });

  test('[flow-t379] an event that comes before its run waits is kept for it, and taken once', async () => {
    const saga = definePayByTransfer();
    const event = 'velo.payments.transfer-received';
    await withHandlers(async () => {
      let moved: number | undefined;
      // The bank answers while the command before the wait still runs.
      script.onReserve = async () => {
        moved = await sagas.signal(event, 'o41', { iban: 'early' });
      };
      const run = await saga.start({ orderId: 'o41', amount: 900 }, { id: 'early-1' });
      assert.deepEqual([moved, run.status], [0, 'completed']);
      assert.deepEqual(run.results['paid'], { iban: 'early' });
      testMatch.same(script.calls, ['reserve o41', 'ship o41']);
      script.onReserve = undefined;
      const second = await saga.start({ orderId: 'o41', amount: 900 }, { id: 'early-2' });
      assert.equal(second.status, 'waiting');
      assert.equal(await sagas.signal(event, 'o41', { iban: 'x' }), 1);
    });
  });

  test('[flow-t380] an event from before its run started, or of another tenant, is never taken for it', async () => {
    const saga = definePayByTransfer();
    const event = 'velo.payments.transfer-received';
    await withHandlers(async () => {
      await sagas.signal(event, 'o42', { iban: 'of an earlier order' });
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10_000 });
      try {
        script.onReserve = async () => {
          await entityContext.runIn({ tenant: 'shop-b' }, () => sagas.signal(event, 'o42', {}));
        };
        const run = await saga.start({ orderId: 'o42', amount: 900 }, { id: 'early-3' });
        assert.equal(run.status, 'waiting');
      } finally {
        script.onReserve = undefined;
        vi.useRealTimers();
      }
      assert.equal(await sagas.signal(event, 'o42', { iban: 'x' }), 1);
      assert.deepEqual((await saga.find('early-3'))?.results['paid'], { iban: 'x' });
    });
  });

  test('[flow-t381] a delayer that fails stops no start: the wait is written and the recovery ends it', async () => {
    const saga = definePayByTransfer(10 * DAY);
    sagas.use({
      delayer: { schedule: () => Promise.reject(new ServiceUnavailableError('no scheduler')) },
    });
    await withHandlers(async () => {
      const run = await saga
        .start({ orderId: 'o43', amount: 900 }, { id: 'no-timer' })
        .catch(() => undefined);
      assert.equal(run?.status, 'waiting');
      await sagas.recover(new Date(Date.now() + 4 * DAY));
      assert.equal((await saga.find('no-timer'))?.status, 'compensated');
    });
  });

  /** The repositories of the runs and of what is kept for them, which a start makes. */
  const repoOf = (name: string): Repo<SagaRunRecord> => {
    const cls = findByFqn(name) as abstract new () => unknown;
    return repositories.find(cls) as unknown as Repo<SagaRunRecord>;
  };

  test('[flow-t394] an event kept for a run is taken before the run waits, so a store that fails then loses no event', async () => {
    const saga = definePayByTransfer();
    const event = 'velo.payments.transfer-received';
    await withHandlers(async () => {
      script.onReserve = async () => {
        await sagas.signal(event, 'o44', { iban: 'early' });
      };
      const repo = sagas.runs;
      const update = repo.update.bind(repo);
      const spy = vi.spyOn(repo, 'update').mockImplementation(async (id, changes, options) => {
        if ('paid' in ((changes as Partial<SagaRunRecord>).results ?? {})) {
          throw new ServiceUnavailableError('ECONNRESET');
        }
        return update(id, changes, options);
      });
      try {
        await testTool.rejectionOf(saga.start({ orderId: 'o44', amount: 900 }, { id: 'early-4' }));
      } finally {
        spy.mockRestore();
        script.onReserve = undefined;
      }
      assert.equal((await saga.find('early-4'))?.status, 'running');
      await sagas.recover(new Date(Date.now() + DAY));
      const done = await saga.find('early-4');
      assert.deepEqual([done?.status, done?.results['paid']], ['completed', { iban: 'early' }]);
      testMatch.same(script.calls, ['reserve o44', 'ship o44']);
    });
  });

  /** A run whose event was kept beside the write of its wait, and whose store failed then. */
  const recoverKept = async (
    id: string,
    timeoutMs?: number,
  ): Promise<SagaRunRecord<PlaceOrderData> | undefined> => {
    let end: SagaRunRecord<PlaceOrderData> | undefined;
    const saga = definePayByTransfer(timeoutMs);
    await withHandlers(async () => {
      // The first kept event makes the repository.
      await sagas.signal('velo.payments.transfer-received', 'nobody', {});
      const [repo, kept] = [sagas.runs, repoOf('leyyo.flow.saga.SagaEarlyReply')];
      const update = repo.update.bind(repo);
      const find = kept.find.bind(kept);
      let isDown = false;
      const spies = [
        vi.spyOn(repo, 'update').mockImplementation(async (runId, changes, options) => {
          const isWait = (changes as Partial<SagaRunRecord>).status === 'waiting';
          if (isWait) {
            // The bank answers after the run looked for its event and before the wait is written.
            await sagas.signal('velo.payments.transfer-received', id, { iban: 'late' });
          }
          const next = await update(runId, changes, options);
          isDown = isWait;
          return next;
        }),
        vi.spyOn(kept, 'find').mockImplementation(async (...args) => {
          if (isDown) {
            throw new ServiceUnavailableError('ECONNRESET');
          }
          return find(...args);
        }),
      ];
      try {
        await testTool.rejectionOf(saga.start({ orderId: id, amount: 900 }, { id }));
      } finally {
        spies.forEach((spy) => {
          spy.mockRestore();
        });
      }
      assert.equal((await saga.find(id))?.status, 'waiting');
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 4 * DAY });
      try {
        await sagas.recover();
      } finally {
        vi.useRealTimers();
      }
      end = await saga.find(id);
    });
    return end;
  };

  test('[flow-t395] a wait that is over takes the event kept for it before it undoes anything', async () => {
    const end = await recoverKept('kept-1');
    assert.deepEqual([end?.status, end?.results['paid']], ['completed', { iban: 'late' }]);
  });

  test('[flow-t396] a run past its time is undone with the event kept for it among its results', async () => {
    const end = await recoverKept('kept-2', DAY);
    assert.deepEqual([end?.status, end?.results['paid']], ['compensated', { iban: 'late' }]);
  });

  test('[flow-t397] two pods that drop the same kept event both end their recovery round', async () => {
    const saga = definePayByTransfer();
    await withHandlers(async () => {
      await sagas.signal('velo.payments.transfer-received', 'nobody', {});
      await saga.start({ orderId: 'o45', amount: 900 }, { id: 'transfer-6' });
      const at = new Date(Date.now() + 8 * DAY);
      const rounds = await Promise.allSettled([sagas.recover(at), sagas.recover(at)]);
      assert.deepEqual(
        rounds.map((r) => r.status),
        ['fulfilled', 'fulfilled'],
      );
      assert.equal((await saga.find('transfer-6'))?.status, 'compensated');
    });
  });

  test('[flow-t398] kept events that cannot be dropped keep no run from its recovery', async () => {
    const saga = definePayByTransfer();
    await withHandlers(async () => {
      await sagas.signal('velo.payments.transfer-received', 'nobody', {});
      await saga.start({ orderId: 'o46', amount: 900 }, { id: 'transfer-7' });
      const spy = vi
        .spyOn(repoOf('leyyo.flow.saga.SagaEarlyReply'), 'remove')
        .mockRejectedValue(new ServiceUnavailableError('ECONNRESET'));
      try {
        assert.equal(await sagas.recover(new Date(Date.now() + 8 * DAY)), 1);
      } finally {
        spy.mockRestore();
      }
    });
  });

  test('[flow-t400] a run that cannot take an event keeps no other run from it; the error comes last', async () => {
    const saga = definePayByTransfer();
    const event = 'velo.payments.transfer-received';
    await withHandlers(async () => {
      for (const id of ['both-1', 'both-2']) {
        await saga.start({ orderId: 'o47', amount: 900 }, { id });
      }
      const repo = sagas.runs;
      const update = repo.update.bind(repo);
      const spy = vi.spyOn(repo, 'update').mockImplementation(async (id, changes, options) => {
        if (id === 'both-1') {
          throw new ServiceUnavailableError('ECONNRESET');
        }
        return update(id, changes, options);
      });
      try {
        const error = await testTool.rejectionOf(sagas.signal(event, 'o47', { iban: 'x' }));
        assert.ok(error instanceof ServiceUnavailableError);
      } finally {
        spy.mockRestore();
      }
      const statuses = async (): Promise<unknown[]> => [
        (await saga.find('both-1'))?.status,
        (await saga.find('both-2'))?.status,
      ];
      assert.deepEqual(await statuses(), ['waiting', 'completed']);
      // Sent again, it reaches the run that is left.
      assert.equal(await sagas.signal(event, 'o47', { iban: 'x' }), 1);
      assert.deepEqual(await statuses(), ['completed', 'completed']);
    });
  });

  test('[flow-t401] an event kept just before a run started is of an earlier run, never taken for this one', async () => {
    const saga = definePayByTransfer();
    await withHandlers(async () => {
      await sagas.signal('velo.payments.transfer-received', 'o48', { iban: 'earlier' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const run = await saga.start({ orderId: 'o48', amount: 900 }, { id: 'early-5' });
      assert.equal(run.status, 'waiting');
      assert.equal(await sagas.signal('velo.payments.transfer-received', 'o48', {}), 1);
    });
  });

  test('[flow-t291] a run whose wait ends between two pages of a signal hides no other waiting run from it', async () => {
    const saga = definePayByTransfer();
    await withHandlers(async () => {
      // A company pays 120 orders with one transfer: every run waits for the same key.
      const ids = Array.from(
        { length: 120 },
        (_, index) => `bulk-${String(index).padStart(3, '0')}`,
      );
      for (const id of ids) {
        await saga.start({ orderId: 'o-bulk', amount: 900 }, { id });
      }
      // The repository of the runs, which the starts above made; the store of the runs reads it.
      const repo = repositories.find(SagaRun) as unknown as Repo<SagaRunRecord> | undefined;
      assert.ok(repo !== undefined);
      const list = repo.list.bind(repo);
      let pages = 0;
      const spy = vi.spyOn(repo, 'list').mockImplementation(async (...args) => {
        const page = await list(...args);
        pages++;
        if (pages === 1) {
          // The wait of a run of the first page times out on another pod meanwhile.
          await sagas.wake('bulk-003', later(4 * DAY));
        }
        return page;
      });
      try {
        assert.equal(await sagas.signal('velo.payments.transfer-received', 'o-bulk', {}), 119);
      } finally {
        spy.mockRestore();
      }
      const waiting = [];
      for (const id of ids) {
        const status = (await saga.find(id))?.status;
        if (status !== 'completed') {
          waiting.push([id, status]);
        }
      }
      assert.deepEqual(waiting, [['bulk-003', 'compensated']]);
    });
  });

  test('[saga-t39] a wait that times out undoes the completed steps', async () => {
    const saga = definePayByTransfer();
    await withHandlers(async () => {
      await saga.start({ orderId: 'o22', amount: 900 }, { id: 'transfer-2' });
      assert.equal((await sagas.wake('transfer-2', later(DAY)))?.status, 'waiting');
      const undone = await sagas.wake('transfer-2', later(4 * DAY));
      assert.deepEqual(
        [undone?.status, undone?.error?.name],
        ['compensated', getFqn(SagaWaitTimeoutError)],
      );
      testMatch.same(script.calls, ['reserve o22', 'release res-o22']);
    });
  });

  test('[saga-t40] a run past its deadline while waiting is undone with SagaTimeoutError', async () => {
    const saga = definePayByTransfer(DAY);
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o23', amount: 900 }, { id: 'transfer-3' });
      assert.ok(run.deadline !== undefined);
      assert.deepEqual(scheduled.map(([, at]) => at).sort(), [run.deadline, run.waitUntil].sort());
      const undone = await sagas.wake('transfer-3', later(2 * DAY));
      assert.deepEqual(
        [undone?.status, undone?.error?.name],
        ['compensated', getFqn(SagaTimeoutError)],
      );
    });
  });

  test('[saga-t41] a step that keeps failing stops at the deadline of the run, and is undone', async () => {
    settings.load();
    settings.$testSet(SagaSettings, { retryTimes: 100, retryDelayMs: 5, retryMaxDelayMs: 5 });
    script.charge = 'down';
    const saga = sagas.define<PlaceOrderData>({
      fqn: 'velo.sales.QuickOrder',
      timeoutMs: 40,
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
          name: 'charge',
          run: (data, ctx) =>
            Object.assign(new Charge(), {
              orderId: data.orderId,
              amount: data.amount,
              runId: ctx.runId,
              key: ctx.key,
              attempt: ctx.attempt,
            }),
          compensate: (data) => Object.assign(new Refund(), { paymentId: `pay-${data.orderId}` }),
        },
      ],
    });
    sagas.use({ delayer: { schedule: () => Promise.resolve() } });
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o24', amount: 10 }, { id: 'quick-1' });
      assert.deepEqual([run.status, run.error?.name], ['compensated', getFqn(SagaTimeoutError)]);
      assert.ok(script.calls.includes('refund pay-o24'));
      assert.ok(script.calls.includes('release res-o24'));
    });
  });

  test('[saga-t42] the recovery wakes a waiting run whose wake was lost', async () => {
    const saga = definePayByTransfer();
    await withHandlers(async () => {
      await saga.start({ orderId: 'o25', amount: 900 }, { id: 'transfer-5' });
      assert.equal(await sagas.recover(new Date(Date.now() + 4 * DAY)), 1);
      assert.equal((await saga.find('transfer-5'))?.status, 'compensated');
    });
  });

  test('[saga-t43] a step with both run and waitFor, or a saga timeoutMs of 0, is a developer error', () => {
    assert.throws(
      () =>
        sagas.define<PlaceOrderData>({
          fqn: 'velo.sales.Both',
          steps: [
            {
              name: 'both',
              run: (data) => Object.assign(new Ship(), { orderId: data.orderId }),
              waitFor: { event: 'velo.x.y', key: (data) => data.orderId },
            },
          ],
        }),
      (e: unknown) => (e as DeveloperError).params['field'] === 'waitFor',
    );
    assert.throws(
      () =>
        sagas.define<PlaceOrderData>({
          fqn: 'velo.sales.NoTime',
          timeoutMs: 0,
          steps: [
            { name: 'ship', run: (data) => Object.assign(new Ship(), { orderId: data.orderId }) },
          ],
        }),
      (e: unknown) => (e as DeveloperError).code === 'leyyo.flow.saga.invalid-timeout',
    );
  });
});

describe('failed runs and metrics', () => {
  test('[saga-t45] a person tries the compensation of a failed run again, from where it stopped', async () => {
    fastRetries();
    script.ship = 'refuse';
    script.refund = 'down';
    const saga = definePlaceOrder();
    await withHandlers(async () => {
      const failed = await saga.start({ orderId: 'o41', amount: 30 }, { id: 'failed-1' });
      assert.equal(failed.status, 'failed');
      script.refund = 'ok';
      const done = await sagas.retryCompensation('failed-1');
      assert.deepEqual([done.status, done.compensationError], ['compensated', undefined]);
      assert.ok(script.calls.includes('release res-o41'));
    });
  });

  test('[saga-t46] a failed run is closed as handled once; other runs refuse both operations', async () => {
    fastRetries();
    script.ship = 'refuse';
    script.refund = 'down';
    const saga = definePlaceOrder();
    await withHandlers(async () => {
      await saga.start({ orderId: 'o42', amount: 30 }, { id: 'failed-2' });
      const closed = await sagas.close('failed-2', 'refunded by hand');
      assert.deepEqual(
        [closed.status, closed.closeNote, typeof closed.closedAt],
        ['failed', 'refunded by hand', 'string'],
      );
      assert.ok(
        (await testTool.rejectionOf(sagas.close('failed-2'))) instanceof SagaRunNotFailedError,
      );
      script.ship = 'ok';
      await saga.start({ orderId: 'o43', amount: 30 }, { id: 'done-1' });
      const error = await testTool.rejectionOf(sagas.retryCompensation('done-1'));
      assert.ok(error instanceof SagaRunNotFailedError);
    });
  });

  test('[saga-t47] a run that ends is counted by saga and status, with its duration', async () => {
    const counted: [string, unknown][] = [];
    metricFactory.use({
      createCounter: (spec) => ({
        inc: (labels) => {
          counted.push([spec.name, labels]);
        },
      }),
      createHistogram: (spec) => ({
        observe: (labels) => {
          counted.push([spec.name, labels]);
        },
      }),
      createGauge: () => ({ inc: () => undefined, dec: () => undefined, set: () => undefined }),
    });
    const saga = definePlaceOrder();
    try {
      await withHandlers(async () => {
        await saga.start({ orderId: 'o44', amount: 30 });
      });
    } finally {
      metricFactory.$testReset();
    }
    assert.deepEqual(
      counted.filter(([name]) => name.startsWith('saga_')),
      [
        ['saga_runs_total', { saga: FQN, status: 'completed' }],
        ['saga_run_duration_seconds', { saga: FQN, status: 'completed' }],
      ],
    );
  });
});

describe('replies of queued commands', () => {
  const HOUR = 3_600_000;
  const later = (ms: number): string => new Date(Date.now() + ms).toISOString();

  /** Charges through a queue (here a local handler answers the "job id") and waits for the reply. */
  function definePayQueued(): Saga<PlaceOrderData> {
    sagas.use({ delayer: { schedule: () => Promise.resolve() } });
    return sagas.define<PlaceOrderData>({
      fqn: 'velo.sales.PayQueued',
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
          name: 'charge',
          awaitReply: { timeoutMs: HOUR },
          run: (data, ctx) =>
            Object.assign(new Charge(), {
              orderId: data.orderId,
              amount: data.amount,
              runId: ctx.runId,
              key: ctx.key,
              attempt: ctx.attempt,
            }),
          compensate: (_, results) =>
            Object.assign(new Refund(), { paymentId: results['charge'] as string }),
        },
        { name: 'ship', run: (data) => Object.assign(new Ship(), { orderId: data.orderId }) },
      ],
    });
  }

  test('[saga-t49] a step waits for the reply of its queued command and goes on with its result', async () => {
    const saga = definePayQueued();
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'q1', amount: 10 }, { id: 'queued-1' });
      assert.deepEqual([run.status, run.results['charge']], ['waiting', 'pay-q1']);
      assert.equal(await sagas.reply({ jobId: 'pay-other', result: 'x' }), 0);
      assert.equal(await sagas.reply({ jobId: 'pay-q1', result: 'payment-77' }), 1);
      const done = await saga.find('queued-1');
      assert.deepEqual([done?.status, done?.results['charge']], ['completed', 'payment-77']);
      testMatch.same(script.calls, ['reserve q1', 'charge q1', 'ship q1']);
    });
  });

  test('[saga-t50] a refused reply undoes the steps before; a reply that never comes undoes the step too', async () => {
    const saga = definePayQueued();
    await withHandlers(async () => {
      await saga.start({ orderId: 'q2', amount: 10 }, { id: 'queued-2' });
      await sagas.reply({
        jobId: 'pay-q2',
        error: { name: 'velo.payments.CardDeclinedError', message: 'declined' },
      });
      const refused = await saga.find('queued-2');
      assert.deepEqual(
        [refused?.status, refused?.error?.name, refused?.error?.step],
        ['compensated', 'velo.payments.CardDeclinedError', 'charge'],
      );
      testMatch.same(script.calls, ['reserve q2', 'charge q2', 'release res-q2']);
      script.calls.length = 0;
      await saga.start({ orderId: 'q3', amount: 10 }, { id: 'queued-3' });
      const lapsed = await sagas.wake('queued-3', later(2 * HOUR));
      assert.deepEqual(
        [lapsed?.status, lapsed?.error?.name],
        ['compensated', getFqn(SagaWaitTimeoutError)],
      );
      testMatch.same(script.calls, ['reserve q3', 'charge q3', 'refund pay-q3', 'release res-q3']);
    });
  });

  test('[saga-t53] a reply that comes before its run waits is kept and taken by the run', async () => {
    const saga = definePayQueued();
    await withHandlers(async () => {
      assert.equal(await sagas.reply({ jobId: 'pay-q4', result: 'payment-early' }), 0);
      const run = await saga.start({ orderId: 'q4', amount: 10 }, { id: 'queued-4' });
      assert.deepEqual([run.status, run.results['charge']], ['completed', 'payment-early']);
      assert.equal(run.waitKey, undefined);
      // The kept reply is taken once: a later run with the same job id waits again.
      const again = await saga.start({ orderId: 'q4', amount: 10 }, { id: 'queued-5' });
      assert.equal(again.status, 'waiting');
    });
  });

  test('[flow-t407] a reply kept for a run whose wait is over is taken before anything is undone', async () => {
    const saga = definePayQueued();
    await withHandlers(async () => {
      // The first kept reply makes the repository.
      await sagas.reply({ jobId: 'job-other', result: 1 });
      const repo = sagas.runs;
      const update = repo.update.bind(repo);
      let isDown = false;
      const kept = repositories.find(
        findByFqn('leyyo.flow.saga.SagaEarlyReply') as abstract new () => unknown,
      ) as unknown as Repo<SagaRunRecord>;
      const find = kept.find.bind(kept);
      const spies = [
        vi.spyOn(repo, 'update').mockImplementation(async (id, changes, options) => {
          const isWait = (changes as Partial<SagaRunRecord>).status === 'waiting';
          if (isWait) {
            await sagas.reply({ jobId: 'pay-q6', result: 'payment-78' });
          }
          const next = await update(id, changes, options);
          isDown = isWait;
          return next;
        }),
        vi.spyOn(kept, 'find').mockImplementation(async (...args) => {
          if (isDown) {
            throw new ServiceUnavailableError('ECONNRESET');
          }
          return find(...args);
        }),
      ];
      try {
        await testTool.rejectionOf(saga.start({ orderId: 'q6', amount: 10 }, { id: 'queued-6' }));
      } finally {
        spies.forEach((spy) => {
          spy.mockRestore();
        });
      }
      const done = await sagas.wake('queued-6', later(2 * HOUR));
      assert.deepEqual([done?.status, done?.results['charge']], ['completed', 'payment-78']);
      testMatch.same(script.calls, ['reserve q6', 'charge q6', 'ship q6']);
    });
  });

  test('[saga-t54] a kept reply no run takes is dropped by the recovery after replyKeepMs', async () => {
    const saga = definePayQueued();
    await withHandlers(async () => {
      assert.equal(await sagas.reply({ jobId: 'job-nobody', result: 1 }), 0);
      const kept = async (): Promise<number> =>
        (
          await recordStores
            .get()
            .collection('leyyo_saga_runs_replies')
            .find({ isConsistent: true })
        ).filter((r) => r.key.includes('job-nobody')).length;
      assert.equal(await kept(), 1);
      await sagas.recover(new Date(Date.now() + 86_400_000));
      assert.equal(await kept(), 1);
      await sagas.recover(new Date(Date.now() + 8 * 86_400_000));
      assert.deepEqual([await kept(), saga.fqn], [0, 'velo.sales.PayQueued']);
    });
  });

  test('[saga-t51] awaitReply belongs to a step with run, with a whole timeoutMs', () => {
    const code = (steps: unknown[]): string => {
      try {
        sagas.define({ fqn: 'velo.sales.BadReply', steps: steps as never });
        return '';
      } catch (e) {
        return String((e as DeveloperError).params['field']);
      } finally {
        sagas.$testReset();
      }
    };
    assert.equal(
      code([{ name: 'paid', waitFor: { event: 'velo.x.y', key: () => 'k' }, awaitReply: {} }]),
      'awaitReply',
    );
    assert.equal(
      code([{ name: 'charge', run: () => new Charge(), awaitReply: { timeoutMs: 0 } }]),
      'awaitReply',
    );
  });
});
