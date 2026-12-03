import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { backgroundWork, packageGuard, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { FlowHost, flowRecoveries, timerDelayer } from '@leyyo/flow';

afterEach(() => {
  flowRecoveries.$testReset();
  backgroundWork.$testReset();
});

describe('recoveries', () => {
  test('[flow-t110] the package is registered once, and a recovery name once', () => {
    assert.equal(packageGuard.has('@leyyo/flow'), true);
    flowRecoveries.register('velo.test.runs', () => Promise.resolve(0));
    assert.throws(
      () => {
        flowRecoveries.register('velo.test.runs', () => Promise.resolve(0));
      },
      (e: unknown) => (e as DeveloperError).code === 'leyyo.flow.duplicate-recovery',
    );
  });

  test('[flow-t111] runAll asks every recovery and sums them; one that fails does not stop the others', async () => {
    const seen: string[] = [];
    flowRecoveries.register('velo.test.a', () => {
      seen.push('a');
      return Promise.resolve(2);
    });
    flowRecoveries.register('velo.test.broken', () => Promise.reject(new TypeError('store down')));
    flowRecoveries.register('velo.test.b', () => {
      seen.push('b');
      return Promise.resolve(1);
    });
    assert.equal(await flowRecoveries.runAll(), 3);
    assert.deepEqual(seen, ['a', 'b']);
  });

  test('[flow-t112] FlowHost runs a round when the application is ready and stops at the drain', async () => {
    let rounds = 0;
    flowRecoveries.register('velo.test.count', () => {
      rounds++;
      return Promise.resolve(0);
    });
    const lifecycle = testTool.lifecycle([FlowHost] as never[]);
    await lifecycle.start();
    for (let index = 0; index < 50 && rounds === 0; index++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await lifecycle.stop();
    assert.equal(rounds, 1);
  });

  test('[flow-t113] timerDelayer wakes the target at its time', async () => {
    const woken: string[] = [];
    const delayer = timerDelayer((target, at) => {
      woken.push(target);
      assert.ok(at.endsWith('Z'));
      return Promise.resolve();
    });
    await delayer.schedule('run-1', new Date(Date.now() + 10).toISOString());
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(woken, ['run-1']);
  });

  test('[flow-t223] a wake of timerDelayer is pending work of backgroundWork until it ends', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let isWoken = false;
    const delayer = timerDelayer(() => {
      isWoken = true;
      return gate;
    });
    await delayer.schedule('run-2', new Date().toISOString());
    await testTool.until(() => isWoken);
    assert.equal(backgroundWork.pending, 1);
    release();
    await backgroundWork.settle();
    assert.equal(backgroundWork.pending, 0);
  });
  test('[flow-t257] a timer of timerDelayer that waits does not keep the process alive', async () => {
    const timers = (): number =>
      process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
    const before = timers();
    let isWoken = false;
    const delayer = timerDelayer(() => {
      isWoken = true;
      return Promise.resolve();
    });
    await delayer.schedule('run-3', new Date(Date.now() + 3_600_000).toISOString());
    assert.equal(timers(), before);
    assert.equal(isWoken, false);
  });
});
