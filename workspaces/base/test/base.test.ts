import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { backgroundWork, packageGuard, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { FlowHost, FlowRecoveryStoppedError, flowRecoveries, timerDelayer } from '@leyyo/flow';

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

  test('[flow-t271] a stalled recovery cannot hold drain or run the callbacks after it', async () => {
    const host = new FlowHost();
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<number>();
    let rounds = 0;
    let later = 0;
    flowRecoveries.register('velo.test.stalled', (_now, signal) => {
      assert.ok(signal);
      rounds++;
      started.resolve(signal);
      return release.promise;
    });
    flowRecoveries.register('velo.test.later', () => {
      later++;
      return Promise.resolve(0);
    });
    const call = { stage: 'drain' as const, signal: new AbortController().signal, timeoutMs: 40 };
    try {
      await host.start();
      const signal = await started.promise;
      await host.stop(call);
      assert.equal(signal.aborted, true);
      assert.equal(rounds, 1);
    } finally {
      release.resolve(0);
      await host.stop(call);
    }
    assert.equal(later, 0);
  });

  test('[flow-t272] a start after a timed-out stop runs a new loop that the stalled round cannot disturb', async () => {
    const host = new FlowHost();
    const calls: { signal: AbortSignal; release: PromiseWithResolvers<number> }[] = [];
    flowRecoveries.register('velo.test.stalled', (_now, signal) => {
      assert.ok(signal);
      const release = Promise.withResolvers<number>();
      calls.push({ signal, release });
      return release.promise;
    });
    const call = { stage: 'drain' as const, signal: new AbortController().signal, timeoutMs: 40 };
    onTestFinished(async () => {
      for (const c of calls) {
        c.release.resolve(0);
      }
      await host.stop(call);
    });
    await host.start();
    await testTool.until(() => calls.length === 1);
    await host.stop(call);
    await host.start();
    // The new loop runs although the round of the first one has not settled.
    await testTool.until(() => calls.length === 2);
    calls[0]?.release.resolve(0);
    await testTool.flush();
    // The late end of the first loop leaves the new one current: no third loop, and its stop
    // still reaches the new loop.
    await host.start();
    assert.equal(calls.length, 2);
    const second = calls[1];
    assert.ok(second);
    assert.equal(second.signal.aborted, false);
    await host.stop(call);
    assert.equal(second.signal.aborted, true);
  });

  test('[flow-t273] a direct stop waits for a recovery round however long it runs', async () => {
    vi.useFakeTimers();
    const host = new FlowHost();
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<number>();
    flowRecoveries.register('velo.test.long', (_now, signal) => {
      assert.ok(signal);
      started.resolve(signal);
      return release.promise;
    });
    try {
      await host.start();
      const signal = await started.promise;
      let isStopped = false;
      const stopping = host.stop().then(() => {
        isStopped = true;
      });
      assert.ok(signal.reason instanceof FlowRecoveryStoppedError);
      // Far beyond the 5 s the stop used to give up after.
      await vi.advanceTimersByTimeAsync(60_000);
      assert.equal(isStopped, false);
      release.resolve(0);
      await stopping;
      assert.equal(isStopped, true);
    } finally {
      release.resolve(0);
      vi.useRealTimers();
    }
  });

  test('[flow-t274] a stop with a drain budget gives up on a round that outlasts half of it', async () => {
    vi.useFakeTimers();
    const host = new FlowHost();
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<number>();
    flowRecoveries.register('velo.test.long', (_now, signal) => {
      assert.ok(signal);
      started.resolve(signal);
      return release.promise;
    });
    const call = { stage: 'drain' as const, signal: new AbortController().signal, timeoutMs: 2000 };
    try {
      await host.start();
      await started.promise;
      let isStopped = false;
      const stopping = host.stop(call).then(() => {
        isStopped = true;
      });
      await vi.advanceTimersByTimeAsync(999);
      assert.equal(isStopped, false);
      await vi.advanceTimersByTimeAsync(1);
      await stopping;
      assert.equal(isStopped, true);
    } finally {
      release.resolve(0);
      await host.stop();
      vi.useRealTimers();
    }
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

  test('[flow-t368] a wake later than the longest timer of Node.js comes at its time, not at the end of that timer', async () => {
    vi.useFakeTimers();
    try {
      const day = 86_400_000;
      const woken: string[] = [];
      const delayer = timerDelayer((target) => {
        woken.push(target);
        return Promise.resolve();
      });
      await delayer.schedule('refund', new Date(Date.now() + 60 * day).toISOString());
      await vi.advanceTimersByTimeAsync(59 * day);
      assert.deepEqual(woken, []);
      await vi.advanceTimersByTimeAsync(day);
      assert.deepEqual(woken, ['refund']);
    } finally {
      vi.useRealTimers();
    }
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
