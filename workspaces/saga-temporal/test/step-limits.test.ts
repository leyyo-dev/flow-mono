import { afterAll, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { callSignal, defineNamespace, Field } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { CqrsCommand, CommandDto, CqrsCommandHandler, type CommandExecutor } from '@leyyo/cqrs';
import { sagas } from '@leyyo/flow-saga';
import { temporalSagas } from '@leyyo/flow-saga-temporal';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';

// The bank of Velo is slow: money taken late must be given back after it was taken, never before.
const address = process.env['FLOW_TEMPORAL_ADDRESS'];
const namespace = process.env['FLOW_TEMPORAL_NAMESPACE'] ?? 'default';
const FQN = defineNamespace('velo.bank');
const bank = { takesMs: 0, running: 0, most: 0, shouldStop: false, events: [] as string[] };

@CqrsCommand()
class Take extends CommandDto<string> {
  @Field('string')
  orderId!: string;
}
@CqrsCommand()
class GiveBack extends CommandDto {
  @Field('string')
  orderId!: string;
}

@CqrsCommandHandler(Take)
class TakeHandler implements CommandExecutor<Take> {
  async execute(): Promise<string> {
    bank.running++;
    bank.most = Math.max(bank.most, bank.running);
    bank.events.push('take');
    const { signal } = callSignal;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, bank.takesMs);
        signal?.addEventListener('abort', () => {
          bank.events.push('told to stop');
          if (bank.shouldStop) {
            clearTimeout(timer);
            reject(signal.reason as Error);
          }
        });
      });
      bank.events.push('taken');
      return 'payment-1';
    } finally {
      bank.running--;
    }
  }
}
@CqrsCommandHandler(GiveBack)
class GiveBackHandler implements CommandExecutor<GiveBack> {
  execute(): void {
    bank.events.push('give back');
  }
}

interface Order {
  readonly orderId: string;
}
const take = {
  name: 'take',
  retry: { times: 1, delayMs: 10, maxDelayMs: 10 },
  run: (d: Order) => Object.assign(new Take(), { orderId: d.orderId }),
  compensate: (d: Order) => Object.assign(new GiveBack(), { orderId: d.orderId }),
};
const plain = sagas.define<Order>({ fqn: FQN.of('Plain'), steps: [take] });
const timed = sagas.define<Order>({
  fqn: FQN.of('Timed'),
  steps: [{ ...take, timeoutMs: 300 }],
});
const deadline = sagas.define<Order>({ fqn: FQN.of('Deadline'), timeoutMs: 600, steps: [take] });

const lifecycle = testTool.lifecycle([TakeHandler, GiveBackHandler] as never[]);
let worker: Worker | undefined;
let running: Promise<void> | undefined;
let client: Client;
let connection: Connection | undefined;
let native: NativeConnection | undefined;

describe.skipIf(address === undefined)('steps past their time (FLOW_TEMPORAL_ADDRESS)', () => {
  beforeAll(async () => {
    await lifecycle.start();
    connection = await Connection.connect({ address: address ?? '' });
    native = await NativeConnection.connect({ address: address ?? '' });
    const taskQueue = `leyyo-sagas-limits-${randomUUID()}`;
    client = new Client({ connection, namespace });
    temporalSagas.use({ client, taskQueue });
    worker = await temporalSagas.worker({ connection: native, taskQueue, namespace });
    running = worker.run();
  }, 120_000);

  beforeEach(() => {
    Object.assign(bank, { takesMs: 0, running: 0, most: 0, shouldStop: false, events: [] });
  });

  afterAll(async () => {
    worker?.shutdown();
    await running;
    await native?.close();
    await connection?.close();
    await lifecycle.stop();
  });

  test('[flow-t320] a try past its timeoutMs is waited for: the next try and the compensation start after it ended', async () => {
    bank.takesMs = 1500;
    const id = randomUUID();
    await temporalSagas.start(timed, { orderId: id }, { id });
    const run = await temporalSagas.result(id);
    assert.deepEqual(
      [run.status, run.error?.name, bank.most, bank.events],
      [
        'compensated',
        'leyyo.flow.saga.SagaStepTimeoutError',
        1,
        ['take', 'told to stop', 'taken', 'take', 'told to stop', 'taken', 'give back'],
      ],
    );
  }, 60_000);

  test('[flow-t321] a handler that heeds the signal of its call ends at the timeoutMs', async () => {
    Object.assign(bank, { takesMs: 20_000, shouldStop: true });
    const id = randomUUID();
    const from = Date.now();
    await temporalSagas.start(timed, { orderId: id }, { id });
    const run = await temporalSagas.result(id);
    assert.deepEqual(
      [run.status, run.error?.name, bank.events],
      [
        'compensated',
        'leyyo.flow.saga.SagaStepTimeoutError',
        ['take', 'told to stop', 'take', 'told to stop', 'give back'],
      ],
    );
    assert.ok(Date.now() - from < 10_000);
  }, 60_000);

  test('[flow-t322] a saga past its timeoutMs is undone after its running step ended, and the step is not tried again', async () => {
    bank.takesMs = 2000;
    const id = randomUUID();
    await temporalSagas.start(deadline, { orderId: id }, { id });
    const run = await temporalSagas.result(id);
    assert.deepEqual(
      [run.status, run.error?.name, bank.events],
      [
        'compensated',
        'leyyo.flow.saga.SagaTimeoutError',
        ['take', 'told to stop', 'taken', 'give back'],
      ],
    );
  }, 60_000);

  test('[flow-t323] a step without timeoutMs has no limit, as on the record store; its worker proves it is alive', async () => {
    const id = randomUUID();
    await temporalSagas.start(plain, { orderId: id }, { id });
    assert.equal((await temporalSagas.result(id)).status, 'completed');
    const { events } = await client.workflow.getHandle(id).fetchHistory();
    const scheduled = (events ?? []).find(
      (e) => e.activityTaskScheduledEventAttributes,
    )?.activityTaskScheduledEventAttributes;
    assert.ok(Number(scheduled?.startToCloseTimeout?.seconds) > 86_400);
    assert.equal(Number(scheduled?.heartbeatTimeout?.seconds), 30);
  }, 60_000);
});

describe('runs of an earlier version', () => {
  test('[flow-t324] a run started before the tries were waited for replays as it went', async () => {
    const history: unknown = JSON.parse(
      readFileSync(new URL('./fixtures/deadline-0.1.17.json', import.meta.url), 'utf8'),
    );
    const replayed = Worker.runReplayHistory(
      { workflowsPath: fileURLToPath(new URL('../src/workflows.ts', import.meta.url)) },
      history,
    );
    await assert.doesNotReject(replayed);
  }, 120_000);
});
