import { logger, timeLimits } from '@leyyo/core';
import { RunChangedError } from './errors/run-changed.error.ts';
import { runInbox } from './run-inbox.ts';
import type { FlowRun, RunStore } from './run-types.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('LeaseHeartbeat'));

/** What a heartbeat needs: the store, the lease it writes and how often. */
interface HeartbeatParts {
  readonly runs: RunStore;
  /** The lease of this process from now on (`owner`, `leaseUntil`). */
  lease(): { owner: string; leaseUntil: string };
  /** How long a lease holds; it is renewed every third of it. */
  readonly leaseMs: number;
}

/**
 * Renews the lease of a run while one of its steps runs, so a step longer than `leaseMs` is not
 * taken over and run twice. Each beat is a write of the run's revision; an entry added to its inbox
 * meanwhile is kept (`runInbox.save`). A beat that meets another write stops beating: the run was
 * taken over, the work's signal is aborted, and the step's own write finds it out. Any other error
 * of the store is no loss: the next beat tries again.
 */
export class LeaseHeartbeat {
  private _held: FlowRun;
  private _beat: Promise<void> | undefined;
  private readonly _lost = new AbortController();
  private readonly _timer: NodeJS.Timeout;
  private readonly _intervalMs: number;
  private readonly _renewal = new AbortController();

  constructor(
    run: FlowRun,
    private readonly _parts: HeartbeatParts,
  ) {
    this._held = run;
    this._intervalMs = Math.max(1, Math.floor(_parts.leaseMs / 3));
    this._timer = setInterval(() => {
      this._beat ??= this._renew().finally(() => {
        this._beat = undefined;
      });
    }, this._intervalMs);
    this._timer.unref();
  }

  /**
   * Runs the work with the lease of the run renewed meanwhile; answers its result and the run as
   * the last beat wrote it: the base of the step's write. Missing when a pending renewal could
   * not be confirmed within one heartbeat interval, so the step leaves the run for recovery.
   */
  static async during<T>(
    run: FlowRun,
    parts: HeartbeatParts,
    work: (lost: AbortSignal) => Promise<T>,
  ): Promise<{ result: T; held: FlowRun } | undefined> {
    const heartbeat = new LeaseHeartbeat(run, parts);
    let result: T;
    let held: FlowRun | undefined;
    try {
      result = await work(heartbeat._lost.signal);
    } finally {
      held = await heartbeat._stop();
    }
    return held === undefined ? undefined : { result, held };
  }

  /** Stops beating and bounds the wait for any write already in flight. */
  private async _stop(): Promise<FlowRun | undefined> {
    clearInterval(this._timer);
    if (this._beat !== undefined && (await timeLimits.outlasts(this._beat, this._intervalMs))) {
      this._renewal.abort();
      log.warn('a flow lease renewal did not settle in time; the run is left for recovery', {
        run: this._held.id,
        timeoutMs: this._intervalMs,
      });
      return undefined;
    }
    return this._held;
  }

  private async _renew(): Promise<void> {
    if (this._lost.signal.aborted) {
      return;
    }
    const held = this._held;
    try {
      this._held = await runInbox.save(
        this._parts.runs,
        { ...held, ...this._parts.lease() },
        held,
        this._renewal.signal,
      );
    } catch (e) {
      if (this._renewal.signal.aborted) {
        return;
      }
      if (e instanceof RunChangedError) {
        this._lost.abort(e);
      }
      log.warn('the lease of a run could not be renewed during a step', {
        run: held.id,
        isLost: this._lost.signal.aborted,
        error: e instanceof Error ? e.name : typeof e,
      });
    }
  }
}
