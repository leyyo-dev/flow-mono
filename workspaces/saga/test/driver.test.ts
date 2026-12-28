import { afterEach, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { callSignal, Field, logger, ServiceUnavailableError, settings } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  CqrsCommand,
  CommandDto,
  CqrsCommandHandler,
  cqrsCommands,
  type CommandExecutor,
} from '@leyyo/cqrs';
import { repositories } from '@leyyo/entity';
import { MemoryRecordStore } from '@leyyo/record/testing';
import {
  SagaHost,
  sagas,
  SagaSettings,
  type Saga,
  type SagaRunRecord,
  type SagaSpec,
} from '@leyyo/flow-saga';

// The bakery of Velo sends its bread through a slow oven and a slower courier: what the driver
// does while a command runs, when the pod stops, and when the store or the process gives up.
@CqrsCommand()
class Work extends CommandDto<unknown> {
  @Field('string')
  what!: string;
}

/** What each command does, by its name; one without an entry answers `<name> done`. */
const does: Record<string, () => unknown> = {};
/** The commands that began (`bake`) and ended (`bake.`), in order. */
const trace: string[] = [];

@CqrsCommandHandler(Work)
class WorkHandler implements CommandExecutor<Work> {
  async execute(c: Work): Promise<unknown> {
    trace.push(c.what);
    try {
      return c.what in does ? await does[c.what]?.() : `${c.what} done`;
    } finally {
      trace.push(`${c.what}.`);
    }
  }
}

/** The one run as the store has it now, past the memo of the call. */
const stored = async (): Promise<SagaRunRecord | undefined> =>
  (await sagas.runs.list({}, { limit: 1, isConsistent: true })).items[0];
const work = (what: string): Work => Object.assign(new Work(), { what });
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const FQN = 'velo.bakery.Deliver';
let host: SagaHost;
let mounted: ReturnType<typeof mount>;

/** The application with the handler and the sagas. */
function mount() {
  return testTool.lifecycle([WorkHandler, SagaHost] as never[]);
}

interface Delivery {
  readonly orderId: string;
}

/** Mixes (undone), bakes (undone) and delivers. */
function defineDeliver(
  bake: Partial<SagaSpec<Delivery>['steps'][number]> = {},
  timeoutMs?: number,
): Saga<Delivery> {
  return sagas.define<Delivery>({
    fqn: FQN,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    steps: [
      { name: 'mix', run: () => work('mix'), compensate: () => work('unmix') },
      { name: 'bake', run: () => work('bake'), compensate: () => work('unbake'), ...bake },
      { name: 'deliver', run: () => work('deliver') },
    ],
  });
}

/** The saga as another pod drives it: a run it left, its lease over. */
async function left(id: string, changes: Partial<SagaRunRecord>): Promise<void> {
  await sagas.runs.insert({
    id,
    saga: FQN,
    status: 'running',
    step: 1,
    steps: ['mix', 'bake', 'deliver'],
    data: { orderId: id },
    results: { mix: 'mix done' },
    attempts: 1,
    owner: 'dead-pod',
    leaseUntil: new Date(Date.now() - 1000).toISOString(),
    ...changes,
  });
}

const drain = (timeoutMs: number) => ({
  stage: 'drain' as const,
  signal: new AbortController().signal,
  timeoutMs,
});
const use = (values: Partial<SagaSettings>): void => {
  settings.load();
  settings.$testSet(SagaSettings, {
    retryTimes: 2,
    retryDelayMs: 1,
    retryMaxDelayMs: 5,
    ...values,
  });
};

beforeAll(async () => {
  await MemoryRecordStore.create().attach().connect();
});

beforeEach(async () => {
  use({});
  host = new SagaHost();
  mounted = mount();
  await mounted.start();
});

afterEach(async () => {
  await mounted.stop();
  for (const run of (await sagas.runs.list({}, { limit: 100 })).items) {
    await sagas.runs.remove(run.id);
  }
  cqrsCommands.$testReset();
  sagas.$testReset();
  repositories.$testReset();
  settings.$testReset();
  trace.length = 0;
  for (const what of Object.keys(does)) {
    Reflect.deleteProperty(does, what);
  }
});

describe('a saga while the application stops', () => {
  test('[flow-t326] the stop waits for the running step, starts no other and lets the run go; the next pod goes on at once', async () => {
    const saga = defineDeliver();
    const gate = Promise.withResolvers<undefined>();
    does['bake'] = () => gate.promise;
    const started = saga.start({ orderId: 'o1' }, { id: 'o1' });
    await testTool.until(() => trace.includes('bake'));
    let isStopped = false;
    const stopping = mounted.stop().then(() => {
      isStopped = true;
    });
    await pause(20);
    const wasStopped = isStopped;
    gate.resolve(undefined);
    await stopping;
    const run = await started;
    assert.deepEqual(
      [wasStopped, run.status, run.step, run.owner, trace.includes('deliver')],
      [false, 'running', 2, undefined, false],
    );
    // The stopped pod takes nothing any more, not even the run it let go.
    assert.equal(await sagas.recover(), 0);
    mounted = mount();
    await mounted.start();
    assert.equal(await sagas.recover(), 1);
    const done = await saga.find('o1');
    assert.deepEqual([done?.status, trace.at(-1)], ['completed', 'deliver.']);
  });

  test('[flow-t327] a step longer than the drain budget keeps its lease, so no pod runs it a second time meanwhile', async () => {
    const saga = defineDeliver();
    const gate = Promise.withResolvers<undefined>();
    does['bake'] = () => gate.promise;
    const lines = logger.$testCapture();
    const started = saga.start({ orderId: 'o2' }, { id: 'o2' });
    await testTool.until(() => trace.includes('bake'));
    await host.drain(drain(50));
    const held = await saga.find('o2');
    assert.ok(held?.owner !== undefined && (held.leaseUntil ?? '') > new Date().toISOString());
    assert.ok(lines.some((l) => l.message.includes('did not end within the drain budget')));
    gate.resolve(undefined);
    assert.deepEqual([(await started).owner, trace.at(-1)], [undefined, 'bake.']);
  });

  test('[flow-t328] the wait before another try ends with the drain; the tries made are kept for the next pod', async () => {
    use({ retryDelayMs: 60_000, retryMaxDelayMs: 60_000 });
    const saga = defineDeliver({
      retry: { times: 2, delayMs: 60_000, maxDelayMs: 60_000, jitter: 'none' },
    });
    does['bake'] = () => Promise.reject(new ServiceUnavailableError('oven cold'));
    const started = saga.start({ orderId: 'o3' }, { id: 'o3' });
    await testTool.until(() => trace.includes('bake.'));
    await host.drain(drain(2000));
    const run = await started;
    assert.deepEqual([run.status, run.step, run.attempts, run.owner], ['running', 1, 1, undefined]);
  });
});

describe('the time of a step', () => {
  test('[flow-t329] a try past timeoutMs is told to stop, and the next try waits until it ended', async () => {
    const saga = defineDeliver({ timeoutMs: 30 });
    let tries = 0;
    let isAborted = false;
    does['bake'] = async () => {
      if (++tries === 1) {
        const signal = callSignal.signal;
        await pause(90);
        isAborted = signal?.aborted === true;
      }
      return 'bread';
    };
    const run = await saga.start({ orderId: 'o4' });
    assert.deepEqual(
      trace.slice(2),
      ['bake', 'bake.', 'bake', 'bake.', 'deliver', 'deliver.'],
      'the second try overlaps the first',
    );
    assert.deepEqual([run.status, isAborted], ['completed', true]);
  });

  test('[flow-t330] a compensation waits until the late command ended, also when the classifier refuses the timeout', async () => {
    const saga = defineDeliver({ timeoutMs: 20, isRetryable: () => false });
    does['bake'] = () => pause(80);
    const run = await saga.start({ orderId: 'o5' });
    assert.deepEqual(
      [run.status, trace.slice(2)],
      ['compensated', ['bake', 'bake.', 'unbake', 'unbake.', 'unmix', 'unmix.']],
    );
  });

  test('[flow-t331] the deadline of the saga ends its running step; its wake takes no run from its driver', async () => {
    const saga = defineDeliver({}, 60);
    does['bake'] = async () => {
      await pause(130);
      return 'bread';
    };
    const run = await saga.start({ orderId: 'o6' }, { id: 'o6' });
    assert.deepEqual(
      [run.status, trace.slice(2), run.error?.name],
      [
        'compensated',
        ['bake', 'bake.', 'unbake', 'unbake.', 'unmix', 'unmix.'],
        'leyyo.flow.saga.SagaTimeoutError',
      ],
    );
  });

  test('[flow-t332] a run taken over past its deadline undoes the step its dead driver had begun', async () => {
    defineDeliver({}, 1000);
    await left('o7', { deadline: new Date(Date.now() - 500).toISOString() });
    await sagas.recover();
    assert.deepEqual(trace, ['unbake', 'unbake.', 'unmix', 'unmix.']);
  });
});

describe('the lease of a run', () => {
  test('[flow-t333] a command longer than leaseMs keeps the lease of its run, past an error of the store', async () => {
    use({ leaseMs: 90 });
    const saga = defineDeliver();
    const isStale: boolean[] = [];
    does['bake'] = async () => {
      const repo = sagas.runs;
      const update = repo.update.bind(repo);
      let isBroken = false;
      repo.update = (...args: Parameters<typeof update>) => {
        if (!isBroken) {
          isBroken = true;
          return Promise.reject(new ServiceUnavailableError('ECONNRESET'));
        }
        return update(...args);
      };
      for (let index = 0; index < 6; index++) {
        await pause(50);
        const run = await stored();
        isStale.push((run?.leaseUntil ?? '') < new Date().toISOString());
      }
      return 'bread';
    };
    const run = await saga.start({ orderId: 'o8' }, { id: 'o8' });
    assert.deepEqual(isStale, [false, false, false, false, false, false]);
    assert.deepEqual([run.status, run.results['bake']], ['completed', 'bread']);
  });

  test('[flow-t334] a driver that lost its run tells the running command to stop', async () => {
    use({ leaseMs: 60 });
    const saga = defineDeliver();
    let isAborted = false;
    does['bake'] = async () => {
      const signal = callSignal.signal;
      await sagas.runs.update('o9', { owner: 'other-pod' });
      await pause(80);
      isAborted = signal?.aborted === true;
    };
    const run = await saga.start({ orderId: 'o9' }, { id: 'o9' });
    assert.deepEqual([isAborted, run.owner, trace.includes('deliver')], [true, 'other-pod', false]);
  });

  test('[flow-t335] a step that ends its process again and again is undone past maxTakeOvers', async () => {
    defineDeliver();
    await left('o10', { takeOvers: 2 });
    does['bake'] = async () => {
      // The process dies here: another round of the recovery finds the run as it was.
      await sagas.runs.update('o10', {
        owner: 'dead-pod',
        leaseUntil: new Date(Date.now() - 1000).toISOString(),
      });
    };
    await sagas.recover();
    const third = trace.length;
    await sagas.recover();
    const run = await sagas.runs.get('o10');
    assert.deepEqual(
      [third, run.status, run.error?.name, trace.slice(2)],
      [
        2,
        'compensated',
        'leyyo.flow.saga.SagaTakeOverLimitError',
        ['unbake', 'unbake.', 'unmix', 'unmix.'],
      ],
    );
  });

  test('[flow-t336] a compensation that ends its process past maxTakeOvers leaves the run failed; a run let go is no take-over', async () => {
    defineDeliver();
    await left('o11', { status: 'compensating', takeOvers: 3 });
    const free = { owner: undefined, takeOvers: 3 } as unknown as Partial<SagaRunRecord>;
    await left('o12', free);
    assert.equal(await sagas.recover(), 2);
    const [failed, done] = [await sagas.runs.get('o11'), await sagas.runs.get('o12')];
    assert.deepEqual(
      [failed.status, failed.compensationError?.name, done.status],
      ['failed', 'leyyo.flow.saga.SagaTakeOverLimitError', 'completed'],
    );
    assert.equal(trace.includes('unbake'), false);
  });
});

describe('a result that cannot be kept', () => {
  test('[flow-t337] a result JSON cannot hold sends the command no second time; its step is undone', async () => {
    const saga = defineDeliver();
    does['bake'] = () => ({ loaves: 3n });
    const run = await saga.start({ orderId: 'o13' }, { id: 'o13' });
    assert.deepEqual(
      [run.status, run.error?.name, run.error?.step, trace.slice(2)],
      [
        'compensated',
        'leyyo.flow.saga.SagaResultError',
        'bake',
        ['bake', 'bake.', 'unbake', 'unbake.', 'unmix', 'unmix.'],
      ],
    );
  });

  test('[flow-t338] a function in a result is left out, as in JSON', async () => {
    const saga = defineDeliver();
    does['bake'] = () => ({ loaves: 3, eat: () => 'crumbs' });
    const run = await saga.start({ orderId: 'o14' });
    assert.deepEqual(
      [run.status, run.results['bake'], trace.filter((t) => t === 'bake').length],
      ['completed', { loaves: 3 }, 1],
    );
  });

  test('[flow-t339] a store that refuses the result gets it again, never the command; the step is undone in the end', async () => {
    const saga = defineDeliver();
    does['bake'] = () => 'bread\u0000';
    const repo = sagas.runs;
    const update = repo.update.bind(repo);
    let refused = 0;
    repo.update = (...args: Parameters<typeof update>) => {
      if (JSON.stringify(args[1]).includes('u0000')) {
        refused++;
        return Promise.reject(new ServiceUnavailableError('invalid byte sequence'));
      }
      return update(...args);
    };
    const run = await saga.start({ orderId: 'o15' }, { id: 'o15' });
    assert.deepEqual(
      [run.status, run.error?.name, refused, trace.filter((t) => t === 'bake').length],
      ['compensated', 'leyyo.flow.saga.SagaResultError', 3, 1],
    );
  });

  test('[flow-t340] a write whose answer was lost is found done and goes on', async () => {
    const saga = defineDeliver();
    const repo = sagas.runs;
    const update = repo.update.bind(repo);
    let isLost = false;
    repo.update = async (...args: Parameters<typeof update>) => {
      const written = await update(...args);
      if (!isLost && (args[1] as { step?: number }).step === 2) {
        isLost = true;
        throw new ServiceUnavailableError('ECONNRESET');
      }
      return written;
    };
    const run = await saga.start({ orderId: 'o16' });
    assert.deepEqual(
      [isLost, run.status, trace.filter((t) => t === 'bake').length],
      [true, 'completed', 1],
    );
  });
});
