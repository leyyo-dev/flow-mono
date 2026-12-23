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

/** A run store that counts its opens and fails them while `failure` is set. */
interface ColdRuns {
  readonly store: RunStore;
  opens: number;
  failure: Error | undefined;
}

function coldRuns(): ColdRuns {
  const cold: ColdRuns = {
    store: {
      open: () => {
        cold.opens++;
        return cold.failure === undefined ? Promise.resolve() : Promise.reject(cold.failure);
      },
    } as RunStore,
    opens: 0,
    failure: undefined,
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
});
