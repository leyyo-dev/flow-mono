import { createHash } from 'node:crypto';
import { logger } from '@leyyo/core';
import { runIsolation } from './run-isolation.ts';
import type { FlowRun, InboxEntry, RunStore } from './run-types.ts';
import { waitEnds } from './wait-ends.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('EarlySignals'));

/** A signal as a call names it. */
interface SignalName {
  readonly name: string;
  readonly key: string;
}

/** The signals that came before a run waited for them, kept in the run store until one does. */
class EarlySignals {
  /** Keeps a signal of the active call; the latest one of its name and key replaces the last. */
  async keep(runs: RunStore, signal: SignalName, output: unknown): Promise<string> {
    const id = this._idOf(signal, runIsolation.capture());
    await runs.keepSignal({ id, output, keptAt: new Date().toISOString() });
    return id;
  }

  /**
   * The kept signals the waits of a run may take, as entries for its inbox: of its own tenant, or
   * of a call without one (a webhook). One from before the run started is of an earlier run with
   * the same key, never this one's: no margin for the clocks of two pods, since a run that takes
   * another one's answer is worse than one that waits for its own.
   */
  async entriesOf(runs: RunStore, run: FlowRun): Promise<InboxEntry[]> {
    const entries = new Map<string, InboxEntry>();
    for (const wait of run.waits) {
      const { signal } = wait;
      // A task or a called run answers its run by the run's id.
      if (signal === undefined || waitEnds.of(wait) !== undefined) {
        continue;
      }
      const ids = new Set([this._idOf(signal, run.isolation), this._idOf(signal, undefined)]);
      for (const id of ids) {
        const kept = entries.has(id) ? undefined : await runs.findSignal(id);
        if (kept !== undefined && kept.keptAt >= run.startedAt) {
          entries.set(id, { id, signal, output: kept.output });
          break;
        }
      }
    }
    return [...entries.values()];
  }

  /** Drops the signals no run took for `keepMs`; a failure is left to the next round. */
  async expire(runs: RunStore, now: Date, keepMs: number): Promise<void> {
    try {
      await runs.dropSignals(new Date(now.getTime() - keepMs).toISOString());
    } catch (e) {
      log.warn('the kept signals no run took could not be dropped; the next round tries again', e);
    }
  }

  /** Short and of one form whatever the signal and its key are. */
  private _idOf(signal: SignalName, isolation: FlowRun['isolation']): string {
    const text = JSON.stringify([signal.name, signal.key, runIsolation.keyOf(isolation)]);
    return createHash('sha256').update(text).digest('hex');
  }
}

/**
 * The signals that came before their wait.
 * @internal
 */
export const earlySignals = new EarlySignals();
