import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, Field, getFqn, ServiceUnavailableError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { CqrsCommand, CommandDto, CqrsCommandHandler, type CommandExecutor } from '@leyyo/cqrs';
import { entityContext, RecordNotFoundError } from '@leyyo/entity';
import { SagaResultError, sagas } from '@leyyo/flow-saga';
import { temporalSagas } from '@leyyo/flow-saga-temporal';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, type Worker } from '@temporalio/worker';
import { vitestKit } from '@leyyo/test/vitest';

// Two shops rent out bikes with one application on one Temporal namespace; no shop ever sees or
// moves the runs of the other.
const address = process.env['FLOW_TEMPORAL_ADDRESS'];
const namespace = process.env['FLOW_TEMPORAL_NAMESPACE'] ?? 'default';
const FQN = defineNamespace('velo.rental');
const RETURNED = 'velo.rental.returned';
/** The tenant each command, key and end ran as. */
const ranAs: string[] = [];
const script = { result: undefined as unknown, isUndoDown: false };
const tenantNow = (): string => entityContext.isolationValues()?.['tenant'] ?? 'none';
const as = <T>(tenant: string, work: () => Promise<T>): Promise<T> =>
  entityContext.runIn({ tenant }, work);

@CqrsCommand()
class Lend extends CommandDto<unknown> {
  @Field('string')
  bikeId!: string;
}
@CqrsCommand()
class TakeBack extends CommandDto {
  @Field('string')
  bikeId!: string;
}
@CqrsCommandHandler(Lend)
class LendHandler implements CommandExecutor<Lend> {
  execute(c: Lend): Promise<unknown> {
    ranAs.push(`lend ${tenantNow()}`);
    return Promise.resolve(script.result ?? `lent ${c.bikeId}`);
  }
}
@CqrsCommandHandler(TakeBack)
class TakeBackHandler implements CommandExecutor<TakeBack> {
  execute(): Promise<void> {
    ranAs.push(`undo ${tenantNow()}`);
    return script.isUndoDown
      ? Promise.reject(new ServiceUnavailableError('yard closed'))
      : Promise.resolve();
  }
}

interface Rental {
  readonly bikeId: string;
}
const retry = { times: 1, delayMs: 10, maxDelayMs: 10 };
const lend = {
  name: 'lend',
  retry,
  run: (d: Rental) => Object.assign(new Lend(), { bikeId: d.bikeId }),
  compensate: (d: Rental) => Object.assign(new TakeBack(), { bikeId: d.bikeId }),
};
const rent = sagas.define<Rental>({
  fqn: FQN.of('Rent'),
  steps: [
    lend,
    {
      name: 'returned',
      waitFor: {
        event: RETURNED,
        key: (d) => {
          ranAs.push(`key ${tenantNow()}`);
          return d.bikeId;
        },
        timeoutMs: 20_000,
      },
    },
  ],
});
/** Its wait times out at once, so the bike is taken back. */
const trial = sagas.define<Rental>({
  fqn: FQN.of('Trial'),
  steps: [lend, { name: 'returned', waitFor: { event: RETURNED, key: () => 'x', timeoutMs: 1 } }],
});

const lifecycle = testTool.lifecycle([LendHandler, TakeBackHandler] as never[]);
let worker: Worker | undefined;
let running: Promise<void> | undefined;
let connection: Connection | undefined;
let native: NativeConnection | undefined;

/** The run once it waits for its bike. */
async function waiting(id: string, tenant: string): Promise<void> {
  await testTool.until(
    async () => (await as(tenant, () => temporalSagas.find(id))).status === 'waiting',
  );
}

describe.skipIf(address === undefined)('tenants on Temporal (FLOW_TEMPORAL_ADDRESS)', () => {
  beforeAll(async () => {
    vitestKit.useRealRun({
      package: '@leyyo/flow-saga-temporal',
      target: 'Temporal development server (temporalio/temporal:latest)',
      kind: 'container',
    });
    entityContext.use({ client: () => 'rental', isolation: { tenant: () => undefined } });
    await lifecycle.start();
    connection = await Connection.connect({ address: address ?? '' });
    native = await NativeConnection.connect({ address: address ?? '' });
    const taskQueue = `leyyo-sagas-tenants-${randomUUID()}`;
    temporalSagas.use({
      client: new Client({ connection, namespace }),
      taskQueue,
      onEnd: () => {
        ranAs.push(`end ${tenantNow()}`);
        return Promise.resolve();
      },
    });
    await temporalSagas.prepare();
    worker = await temporalSagas.worker({ connection: native, taskQueue, namespace });
    running = worker.run();
  }, 120_000);

  beforeEach(() => {
    ranAs.length = 0;
    Object.assign(script, { result: undefined, isUndoDown: false });
  });

  afterAll(async () => {
    worker?.shutdown();
    await running;
    await native?.close();
    await connection?.close();
    await lifecycle.stop();
  });

  test('[flow-t384] every command, key, compensation and end of a run is in the tenant that started it', async () => {
    const id = randomUUID();
    await as('shop-a', () => temporalSagas.start(trial, { bikeId: id }, { id }));
    const run = await as('shop-a', () => temporalSagas.result(id));
    assert.equal(run.status, 'compensated');
    assert.deepEqual(ranAs, ['lend shop-a', 'undo shop-a', 'end shop-a']);
    ranAs.length = 0;
    const other = randomUUID();
    await as('shop-a', () => temporalSagas.start(rent, { bikeId: other }, { id: other }));
    await waiting(other, 'shop-a');
    assert.deepEqual(ranAs, ['lend shop-a', 'key shop-a']);
    await as('shop-a', () => temporalSagas.signal(other, RETURNED, other));
    assert.equal((await as('shop-a', () => temporalSagas.result(other))).status, 'completed');
  }, 60_000);

  test('[flow-t385] a run of another tenant is not found, moved, closed or answered by a start with its id', async () => {
    const id = randomUUID();
    script.isUndoDown = true;
    await as('shop-a', () => temporalSagas.start(trial, { bikeId: id }, { id }));
    assert.equal((await as('shop-a', () => temporalSagas.result(id))).status, 'failed');
    const calls: Record<string, () => Promise<unknown>> = {
      find: () => temporalSagas.find(id),
      result: () => temporalSagas.result(id),
      signal: () => temporalSagas.signal(id, RETURNED, id),
      retryCompensation: () => temporalSagas.retryCompensation(id),
      close: () => temporalSagas.close(id),
      missing: () => temporalSagas.find(randomUUID()),
    };
    const answers: Record<string, unknown> = {};
    for (const [name, call] of Object.entries(calls)) {
      const answer = await as('shop-b', call).then(
        () => 'answered',
        (e: unknown) => (e instanceof RecordNotFoundError ? 'not found' : e),
      );
      answers[name] = answer;
    }
    assert.deepEqual(
      answers,
      Object.fromEntries(Object.keys(calls).map((name) => [name, 'not found'])),
    );
    const start = as('shop-b', () => temporalSagas.start(trial, { bikeId: id }, { id }));
    assert.equal(await testTool.rejectionCodeOf(start), 'leyyo.flow.temporal.id-taken');
    // The system sees every run, and its own tenant still does.
    assert.equal((await temporalSagas.find(id)).status, 'failed');
    assert.ok((await as('shop-a', () => temporalSagas.close(id))).closedAt !== undefined);
  }, 60_000);

  test('[flow-t386] an event of a tenant moves only the runs of that tenant that wait for its key', async () => {
    const [bikeId, a, b] = [randomUUID(), randomUUID(), randomUUID()];
    await as('shop-a', () => temporalSagas.start(rent, { bikeId }, { id: a }));
    await as('shop-b', () => temporalSagas.start(rent, { bikeId }, { id: b }));
    await Promise.all([waiting(a, 'shop-a'), waiting(b, 'shop-b')]);
    // Temporal's visibility follows the waits a moment later.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const moved = await as('shop-b', () => temporalSagas.signalWaiting(RETURNED, bikeId, 'b'));
    assert.equal(moved, 1);
    assert.equal((await as('shop-b', () => temporalSagas.result(b))).results['returned'], 'b');
    assert.equal((await as('shop-a', () => temporalSagas.find(a))).status, 'waiting');
    await as('shop-a', () => temporalSagas.signal(a, RETURNED, bikeId, 'a'));
    assert.equal((await as('shop-a', () => temporalSagas.result(a))).results['returned'], 'a');
  }, 60_000);

  test('[flow-t387] a command whose result is no JSON is not sent again; its step is undone', async () => {
    script.result = { km: 12n };
    const id = randomUUID();
    await temporalSagas.start(trial, { bikeId: id }, { id });
    const run = await temporalSagas.result(id);
    assert.deepEqual([run.status, run.error?.name], ['compensated', getFqn(SagaResultError)]);
    assert.deepEqual(ranAs, ['lend none', 'undo none', 'end none']);
  }, 60_000);
});
