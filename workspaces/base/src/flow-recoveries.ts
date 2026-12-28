import { DeveloperError, logger } from '@leyyo/core';
import type { FlowRecoveries, Recovery } from './types.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('FlowRecoveries'));

class FlowRecoveriesImpl implements FlowRecoveries {
  private readonly _recoveries = new Map<string, Recovery>();

  register(name: string, recovery: Recovery): void {
    if (this._recoveries.has(name)) {
      const problem = `the recovery ${name} is registered already`;
      throw new DeveloperError('leyyo.flow.duplicate-recovery', problem, {
        name,
        problem,
        hint: 'A kind of runs registers its recovery once, when its package loads.',
        fix: 'Register each recovery once, under the name of its package.',
      });
    }
    this._recoveries.set(name, recovery);
  }

  async runAll(now = new Date(), signal?: AbortSignal): Promise<number> {
    let count = 0;
    for (const [name, recovery] of this._recoveries) {
      if (signal?.aborted === true) {
        break;
      }
      try {
        count += await recovery(now, signal);
      } catch (e) {
        if (signal?.reason !== undefined && e === signal.reason) {
          break;
        }
        log.error('a recovery of flow runs failed', e, { name });
      }
    }
    return count;
  }

  $testReset(): void {
    // The recoveries of Leyyo's own packages are registered once, when they load: they stay.
    for (const name of [...this._recoveries.keys()]) {
      if (!name.startsWith('leyyo.')) {
        this._recoveries.delete(name);
      }
    }
  }
}

/** The recoveries of the kinds of runs: `flowRecoveries.register('leyyo.flow.engine', ...)`. */
export const flowRecoveries: FlowRecoveries = new FlowRecoveriesImpl();
