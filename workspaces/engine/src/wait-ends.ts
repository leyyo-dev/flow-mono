import type { WaitEntry } from './run-types.ts';

/** How waits end without their signal: their time passed, or their run is over. */
type WaitEnd = 'time' | 'over';

/**
 * What happens to the things a wait stands for (a task, a called run) when it ends without its
 * signal; a part registers its hook by the name of the signal it waits for.
 */
class WaitEnds {
  private readonly _hooks = new Map<string, (wait: WaitEntry, end: WaitEnd) => Promise<void>>();

  on(signal: string, hook: (wait: WaitEntry, end: WaitEnd) => Promise<void>): void {
    this._hooks.set(signal, hook);
  }

  async ended(waits: readonly WaitEntry[], end: WaitEnd): Promise<void> {
    for (const wait of waits) {
      const hook = wait.signal === undefined ? undefined : this._hooks.get(wait.signal.name);
      if (hook !== undefined) {
        await hook(wait, end);
      }
    }
  }
}

/**
 * The hooks of the waits.
 * @internal
 */
export const waitEnds = new WaitEnds();
