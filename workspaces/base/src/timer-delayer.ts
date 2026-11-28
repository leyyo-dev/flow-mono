import { backgroundWork, logger } from '@leyyo/core';
import type { FlowDelayer } from './types.ts';

const log = logger.named('leyyo.flow.TimerDelayer');

/**
 * Wakes with the timers of `backgroundWork` (unref'd on Node.js, due at the next tick on an
 * isolate): for tests and one process; its waits are lost on restart. A wake that runs is deferred
 * work, so the stop of the application waits for it before the shutdown hooks close its stores.
 */
class TimerDelayer implements FlowDelayer {
  constructor(private readonly _wake: (target: string, at: string) => Promise<unknown>) {}

  schedule(target: string, at: string): Promise<void> {
    backgroundWork.retryLater(
      'leyyo.flow.TimerDelayer.wake',
      Math.max(0, Date.parse(at) - Date.now()),
      () => {
        const wake = this._wake(target, at).then(
          () => undefined,
          (e: unknown) => {
            log.error('a wake at its time failed', e, { target });
          },
        );
        backgroundWork.defer(wake);
        return wake;
      },
    );
    return Promise.resolve();
  }
}

/** A delayer on timers of this process that calls `wake(target, at)` at the time. */
export function timerDelayer(wake: (target: string, at: string) => Promise<unknown>): FlowDelayer {
  return new TimerDelayer(wake);
}
