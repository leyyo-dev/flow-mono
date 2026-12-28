import { logger, timeLimits } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('SagaDrives'));

/**
 * The runs this process drives now, and whether it still begins steps: at the drain no step
 * begins any more, the running ones are waited for.
 */
class SagaDrives {
  private readonly _running = new Map<string, Promise<unknown>>();
  private _stopping = new AbortController();

  /** Whether the application stops: no step begins. */
  isDraining(): boolean {
    return this._stopping.signal.aborted;
  }

  /** Aborted when the drain begins: ends the wait before another try. */
  get stopping(): AbortSignal {
    return this._stopping.signal;
  }

  isDriving(id: string): boolean {
    return this._running.has(id);
  }

  /** Keeps the drive of a run until it ends. */
  async track<T>(id: string, work: () => Promise<T>): Promise<T> {
    const drive = work();
    this._running.set(id, drive);
    try {
      return await drive;
    } finally {
      if (this._running.get(id) === drive) {
        this._running.delete(id);
      }
    }
  }

  /** The application starts: runs are driven (again). */
  resume(): void {
    if (this.isDraining()) {
      this._stopping = new AbortController();
    }
  }

  /**
   * Begins no step any more and waits for the running ones, at most `timeoutMs`; a run whose step
   * does not end in time keeps its lease, so no pod sends its command meanwhile.
   */
  async drain(timeoutMs?: number): Promise<void> {
    this._stopping.abort();
    const all = Promise.allSettled(this._running.values());
    if (timeoutMs === undefined) {
      await all;
      return;
    }
    if (await timeLimits.outlasts(all, timeoutMs)) {
      log.warn(
        'steps of saga runs did not end within the drain budget; their runs are taken over once their lease ends',
        { runs: [...this._running.keys()], timeoutMs },
      );
    }
  }
}

/**
 * The drives of this process.
 * @internal
 */
export const sagaDrives = new SagaDrives();
