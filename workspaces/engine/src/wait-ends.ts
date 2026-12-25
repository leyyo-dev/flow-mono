import type { InboxEntry, WaitEntry } from './run-types.ts';

/** How waits end without their signal: their time passed, or their run is over. */
type WaitEnd = 'time' | 'over';

/** What a part does for the things a wait stands for (a task, a called run). */
interface WaitHooks {
  /**
   * The wait ends without its signal. For a time it is called before the run goes on: afterwards
   * the thing answers no more, or `missed` tells the answer that came first.
   */
  ended(wait: WaitEntry, end: WaitEnd): Promise<void>;
  /** The answer of a thing that ended while its run was not told; `undefined` for none. */
  missed(wait: WaitEntry): Promise<Omit<InboxEntry, 'id'> | undefined>;
  /** Does what the lost timers of the thing had to do until `now`. */
  catchUp?(wait: WaitEntry, now: Date): Promise<void>;
}

/** The hooks of the waits: a part registers them by the name of the signal it waits for. */
class WaitEnds {
  private readonly _hooks = new Map<string, WaitHooks>();

  on(signal: string, hooks: WaitHooks): void {
    this._hooks.set(signal, hooks);
  }

  /** The hooks of a wait for a built-in signal; `undefined` for any other wait. */
  of(wait: Pick<WaitEntry, 'signal'>): WaitHooks | undefined {
    return wait.signal === undefined ? undefined : this._hooks.get(wait.signal.name);
  }

  async ended(waits: readonly WaitEntry[], end: WaitEnd): Promise<void> {
    for (const wait of waits) {
      await this.of(wait)?.ended(wait, end);
    }
  }
}

/**
 * The hooks of the waits.
 * @internal
 */
export const waitEnds = new WaitEnds();
