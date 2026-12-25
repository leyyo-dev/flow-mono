import { randomUUID } from 'node:crypto';
import type { FlowRun, InboxEntry, WaitEntry } from './run-types.ts';
import { waitEnds } from './wait-ends.ts';

/** The first look at a task or a called run, and the longest time between two; it doubles. */
const FIRST_CHECK_MS = 60_000;
const MAX_CHECK_MS = 3_600_000;

/**
 * The waits of runs whose end may have been lost: a timer that never came, a task or a called run
 * that ended while the process that had to tell the run stopped. The recovery looks at them.
 */
export interface RunWaits {
  /**
   * When the recovery has to look at a waiting run (ISO 8601): the earliest `until` or `checkAt` of
   * its waits; `undefined` for a run that waits only for signals of the application, or does not
   * wait. What a run store answers `findDue` by.
   */
  dueAt(run: FlowRun): string | undefined;
}

class RunWaitsImpl implements RunWaits {
  dueAt(run: FlowRun): string | undefined {
    if (run.status !== 'waiting') {
      return undefined;
    }
    return run.waits
      .flatMap((w) => [w.until, this._checkOf(w)])
      .filter((at) => at !== undefined)
      .sort()[0];
  }

  /** When a new wait is looked at first; nothing for a wait no built-in part answers. */
  firstCheck(wait: Pick<WaitEntry, 'signal'>): { checkAt?: string } {
    return waitEnds.of(wait) === undefined
      ? {}
      : { checkAt: new Date(Date.now() + FIRST_CHECK_MS).toISOString() };
  }

  /** The answers the waits missed, as entries for the inbox of their run. */
  async missed(waits: readonly WaitEntry[]): Promise<InboxEntry[]> {
    const entries: InboxEntry[] = [];
    for (const wait of waits) {
      const answer = await waitEnds.of(wait)?.missed(wait);
      if (answer !== undefined) {
        entries.push({ id: randomUUID(), ...answer });
      }
    }
    return entries;
  }

  /** The run whose due checks found nothing: their timers caught up, each looked at later again. */
  async checked(run: FlowRun, now: Date): Promise<FlowRun> {
    const waits: WaitEntry[] = [];
    for (const wait of run.waits) {
      if ((this._checkOf(wait) ?? '9') > now.toISOString()) {
        waits.push(wait);
        continue;
      }
      await waitEnds.of(wait)?.catchUp?.(wait, now);
      const checks = (wait.checks ?? 0) + 1;
      const delayMs = Math.min(MAX_CHECK_MS, FIRST_CHECK_MS * 2 ** Math.min(checks, 10));
      const checkAt = new Date(now.getTime() + delayMs).toISOString();
      waits.push({ ...wait, checks, checkAt });
    }
    return { ...run, waits };
  }

  /** A wait of an earlier version has no `checkAt`: it is looked at once, at the next round. */
  private _checkOf(wait: WaitEntry): string | undefined {
    return waitEnds.of(wait) === undefined
      ? undefined
      : (wait.checkAt ?? new Date(0).toISOString());
  }
}

const impl = new RunWaitsImpl();
/**
 * The waits of runs, for the engine's own parts.
 * @internal
 */
export const ownWaits = impl;
/** When a waiting run is due: `runWaits.dueAt(run)`; for run stores (`RunStore.findDue`). */
export const runWaits: RunWaits = impl;
