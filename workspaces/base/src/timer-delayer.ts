import { logger } from '@leyyo/core';
import type { FlowDelayer } from './types.ts';

const log = logger.named('leyyo.flow.TimerDelayer');

/** Wakes with timers of this process: for tests and one process; its waits are lost on restart. */
class TimerDelayer implements FlowDelayer {
  constructor(private readonly _wake: (target: string, at: string) => Promise<unknown>) {}

  schedule(target: string, at: string): Promise<void> {
    const timer = setTimeout(
      () => {
        this._wake(target, at).catch((e: unknown) => {
          log.error('a wake at its time failed', e, { target });
        });
      },
      Math.max(0, Date.parse(at) - Date.now()),
    );
    timer.unref();
    return Promise.resolve();
  }
}

/** A delayer on timers of this process that calls `wake(target, at)` at the time. */
export function timerDelayer(wake: (target: string, at: string) => Promise<unknown>): FlowDelayer {
  return new TimerDelayer(wake);
}
