import { backgroundWork, logger } from '@leyyo/core';
import type { FlowDelayer } from './types.ts';
import { FQN } from './leyyo/namespace.ts';

/** The longest timer of Node.js. */
const MAX_TIMER_MS = 2_147_483_647;

const log = logger.named(FQN.of('TimerDelayer'));

/**
 * Wakes with the timers of `backgroundWork` (unref'd on Node.js, due at the next tick on an
 * isolate): for tests and one process; its waits are lost on restart. A wake that runs is deferred
 * work, so the stop of the application waits for it before the shutdown hooks close its stores.
 */
class TimerDelayer implements FlowDelayer {
  constructor(private readonly _wake: (target: string, at: string) => Promise<unknown>) {}

  schedule(target: string, at: string): Promise<void> {
    const leftMs = Math.max(0, Date.parse(at) - Date.now());
    if (leftMs > MAX_TIMER_MS) {
      // A longer timer fires at its longest time (24.8 days), and the wake judges by `at`.
      backgroundWork.retryLater('leyyo.flow.TimerDelayer.wait', MAX_TIMER_MS, () =>
        this.schedule(target, at),
      );
      return Promise.resolve();
    }
    backgroundWork.retryLater(
      'leyyo.flow.TimerDelayer.wake',
      leftMs,
      () =>
        this._wake(target, at).then(
          () => undefined,
          (e: unknown) => {
            log.error('a wake at its time failed', e, { target });
          },
        ),
      { isPending: true },
    );
    return Promise.resolve();
  }
}

/** A delayer on timers of this process that calls `wake(target, at)` at the time. */
export function timerDelayer(wake: (target: string, at: string) => Promise<unknown>): FlowDelayer {
  return new TimerDelayer(wake);
}
