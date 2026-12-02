import { logger } from '@leyyo/core';
import { runInbox } from './run-inbox.ts';
import type { FlowRun, RunStore } from './run-types.ts';

const log = logger.named('leyyo.flow.engine.LeaseHeartbeat');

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
 * taken over, and the step's own write finds it out.
 */
export class LeaseHeartbeat {
  private _held: FlowRun;
  private _beat: Promise<void> | undefined;
  private _isLost = false;
  private readonly _timer: NodeJS.Timeout;

  constructor(
    run: FlowRun,
    private readonly _parts: HeartbeatParts,
  ) {
    this._held = run;
    this._timer = setInterval(
      () => {
        this._beat ??= this._renew().finally(() => {
          this._beat = undefined;
        });
      },
      Math.max(1, Math.floor(_parts.leaseMs / 3)),
    );
    this._timer.unref();
  }

  /**
   * Runs the work with the lease of the run renewed meanwhile; answers its result and the run as
   * the last beat wrote it: the base of the step's write.
   */
  static async during<T>(
    run: FlowRun,
    parts: HeartbeatParts,
    work: () => Promise<T>,
  ): Promise<{ result: T; held: FlowRun }> {
    const heartbeat = new LeaseHeartbeat(run, parts);
    try {
      const result = await work();
      return { result, held: await heartbeat.stop() };
    } finally {
      await heartbeat.stop();
    }
  }

  /** Stops beating and answers the run as the last beat wrote it. */
  async stop(): Promise<FlowRun> {
    clearInterval(this._timer);
    await this._beat;
    return this._held;
  }

  private async _renew(): Promise<void> {
    if (this._isLost) {
      return;
    }
    const held = this._held;
    try {
      this._held = await runInbox.save(this._parts.runs, { ...held, ...this._parts.lease() }, held);
    } catch (e) {
      this._isLost = true;
      log.warn('the lease of a run could not be renewed during a step', {
        run: held.id,
        error: e instanceof Error ? e.name : typeof e,
      });
    }
  }
}
