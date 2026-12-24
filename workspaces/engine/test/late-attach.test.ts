import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  type BaseError,
  Injectable,
  logger,
  OnReady,
  ServiceUnavailableError,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  flowEngine,
  FlowEngineHost,
  flowBlueprintStores,
  flowRunStores,
  flowTableStores,
  flowTaskStores,
  type RunStore,
} from '@leyyo/flow-engine';

afterEach(async () => {
  flowRunStores.$testReset();
  flowBlueprintStores.$testReset();
  flowTaskStores.$testReset();
  flowTableStores.$testReset();
  await testResets.$testRun();
});

/**
 * A run store that counts its opens and fails them while `failure` is set; an open waits for
 * `gate` when one is set, and `calls` keeps the order of its opens and its reads.
 */
interface ColdRuns {
  readonly store: RunStore;
  readonly calls: string[];
  opens: number;
  failure: Error | undefined;
  gate: Promise<void> | undefined;
}

function coldRuns(): ColdRuns {
  const cold: ColdRuns = {
    store: {
      open: async () => {
        cold.opens++;
        cold.calls.push('open');
        await cold.gate;
        if (cold.failure !== undefined) {
          throw cold.failure;
        }
        cold.calls.push('opened');
      },
      find: () => {
        cold.calls.push('find');
        return Promise.resolve(undefined);
      },
    } as unknown as RunStore,
    calls: [],
    opens: 0,
    failure: undefined,
    gate: undefined,
  };
  return cold;
}

/** What the application does in a ready hook that runs after the host's. */
const steps: { ready: () => void } = { ready: () => undefined };

@Injectable()
class AppSetup {
  @OnReady({ after: [FlowEngineHost] })
  ready(): void {
    steps.ready();
  }
}

const HOSTS = [FlowEngineHost, AppSetup] as never[];

describe('a run store attached after the engine host opened (record-39)', () => {
  test('[flow-t297] a run store main attached in a ready hook after the host is opened once inside the start; one that cannot open fails the start', async () => {
    const late = coldRuns();
    steps.ready = () => {
      flowRunStores.attach('main', late.store);
    };
    const lifecycle = testTool.lifecycle(HOSTS);
    await lifecycle.start();
    assert.equal(late.opens, 1);
    await lifecycle.stop();
    flowRunStores.$testReset();
    const down = coldRuns();
    down.failure = new ServiceUnavailableError({ store: 'main' });
    steps.ready = () => {
      flowRunStores.attach('main', down.store);
    };
    const error = (await testTool.rejectionOf(testTool.lifecycle(HOSTS).start())) as BaseError;
    testMatch.like(error.params, { stage: 'verify', target: 'FlowEngineHost', member: 'openLate' });
    assert.ok(error.$causes[0] instanceof ServiceUnavailableError, String(error.$causes[0]));
  });

  test('[flow-t298] a run store main attached while the application runs is opened at once; one that cannot open is logged as an error and the attach does not throw', async () => {
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle(HOSTS);
    await lifecycle.start();
    try {
      const late = coldRuns();
      flowRunStores.attach('main', late.store);
      await testTool.until(() => late.opens === 1);
    } finally {
      await lifecycle.stop();
    }
    flowRunStores.$testReset();
    const again = testTool.lifecycle(HOSTS);
    await again.start();
    const lines = logger.$testCapture();
    try {
      const down = coldRuns();
      down.failure = new ServiceUnavailableError({ store: 'main' });
      flowRunStores.attach('main', down.store);
      await testTool.until(() =>
        lines.some((l) => l.message === 'a run store attached after the start failed to open'),
      );
      assert.equal(down.opens, 1);
    } finally {
      await again.stop();
    }
  });

  test('[flow-t299] only main is opened, late as at the start, and nothing is opened once the application stopped', async () => {
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle(HOSTS);
    await lifecycle.start();
    const other = coldRuns();
    flowRunStores.attach('archive', other.store);
    await testTool.flush();
    await lifecycle.stop();
    const after = coldRuns();
    flowRunStores.attach('main', after.store);
    await testTool.flush();
    assert.equal(other.opens, 0);
    assert.equal(after.opens, 0);
  });

  test('[flow-t300] a call in the same turn as the late attach of its run store waits for the opening, while the application runs and inside the start', async () => {
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle(HOSTS);
    await lifecycle.start();
    try {
      const late = coldRuns();
      const opened = Promise.withResolvers<undefined>();
      late.gate = opened.promise;
      flowRunStores.attach('main', late.store);
      const finding = flowEngine.find('none');
      await testTool.flush();
      assert.deepEqual(late.calls, ['open']);
      opened.resolve(undefined);
      assert.equal(await finding, undefined);
      assert.deepEqual(late.calls, ['open', 'opened', 'find']);
    } finally {
      await lifecycle.stop();
    }
    flowRunStores.$testReset();
    // Inside the start: a ready hook attaches the store and uses the engine at once.
    const inStart = coldRuns();
    let found: Promise<unknown> = Promise.resolve();
    steps.ready = () => {
      flowRunStores.attach('main', inStart.store);
      found = flowEngine.find('none');
    };
    const again = testTool.lifecycle(HOSTS);
    await again.start();
    try {
      await found;
      assert.deepEqual(inStart.calls, ['open', 'opened', 'find']);
    } finally {
      await again.stop();
    }
  });

  test('[flow-t301] a call that waited for a late opening that failed fails with its error and never reaches the store; the failure is logged once', async () => {
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle(HOSTS);
    await lifecycle.start();
    const lines = logger.$testCapture();
    try {
      const down = coldRuns();
      const opened = Promise.withResolvers<undefined>();
      down.gate = opened.promise;
      down.failure = new ServiceUnavailableError({ store: 'main' });
      flowRunStores.attach('main', down.store);
      const finding = flowEngine.find('none');
      await testTool.flush();
      assert.deepEqual(down.calls, ['open']);
      opened.resolve(undefined);
      assert.equal(await testTool.rejectionOf(finding), down.failure);
      assert.deepEqual(down.calls, ['open']);
      await testTool.until(() =>
        lines.some((l) => l.message === 'a run store attached after the start failed to open'),
      );
      assert.equal(
        lines.filter((l) => l.message === 'a run store attached after the start failed to open')
          .length,
        1,
      );
    } finally {
      await lifecycle.stop();
    }
  });

  test('[flow-t302] a call on a run store that is open waits for nothing: it reaches the store before it gives the turn back, attached early or late', async () => {
    const early = coldRuns();
    flowRunStores.attach('main', early.store);
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle(HOSTS);
    await lifecycle.start();
    try {
      const finding = flowEngine.find('none');
      // No turn was given back in between: the gate is a check, not a promise per call.
      assert.deepEqual(early.calls, ['open', 'opened', 'find']);
      await finding;
    } finally {
      await lifecycle.stop();
    }
    flowRunStores.$testReset();
    const again = testTool.lifecycle(HOSTS);
    await again.start();
    try {
      const late = coldRuns();
      flowRunStores.attach('main', late.store);
      await testTool.until(() => late.calls.includes('opened'));
      await testTool.flush();
      const finding = flowEngine.find('none');
      assert.deepEqual(late.calls, ['open', 'opened', 'find']);
      await finding;
    } finally {
      await again.stop();
    }
  });

  test('[flow-t303] a call after a late opening that failed opens the store again, once for the calls of one moment; once the application stopped nothing opens it', async () => {
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle(HOSTS);
    await lifecycle.start();
    const down = coldRuns();
    try {
      down.failure = new ServiceUnavailableError({ store: 'main' });
      flowRunStores.attach('main', down.store);
      assert.equal(await testTool.rejectionOf(flowEngine.find('none')), down.failure);
      // Still down: the next call tries again and fails with the error of its own opening.
      down.failure = new ServiceUnavailableError({ store: 'main', again: true });
      assert.equal(await testTool.rejectionOf(flowEngine.find('none')), down.failure);
      assert.equal(down.opens, 2);
      down.failure = undefined;
      await Promise.all([flowEngine.find('none'), flowEngine.find('other')]);
      assert.equal(down.opens, 3);
      assert.deepEqual(down.calls, ['open', 'open', 'open', 'opened', 'find', 'find']);
    } finally {
      await lifecycle.stop();
    }
    flowRunStores.$testReset();
    const again = testTool.lifecycle(HOSTS);
    await again.start();
    const gone = coldRuns();
    gone.failure = new ServiceUnavailableError({ store: 'main' });
    flowRunStores.attach('main', gone.store);
    await testTool.rejectionOf(flowEngine.find('none'));
    await again.stop();
    await flowEngine.find('none');
    assert.equal(gone.opens, 1);
  });
});
