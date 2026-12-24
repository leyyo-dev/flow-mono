import { type AttachWatch, createAttachWatch } from '@leyyo/core';
import type { RunStore } from './run-types.ts';

/**
 * The opening of the engine's run store: once per store, so another store attached with
 * `flowRunStores` is opened again; a failed opening is forgotten so the next call tries again.
 */
class RunStoreOpening {
  /**
   * Tells `FlowEngineHost` of a run store `main` attached after it opened (`createAttachWatch` of
   * `@leyyo/core`), and keeps the opens such an attach begins (record-39).
   */
  readonly watch: AttachWatch<RunStore> = createAttachWatch<RunStore>(
    'leyyo.flow.engine.run-store-watch',
  );
  private _store: RunStore | undefined;
  private _opening: Promise<void> | undefined;
  /** The store attached late whose opening has not succeeded yet. */
  private _late: RunStore | undefined;

  /**
   * What a call of the engine waits for: the opening of a store attached late, begun again when
   * it failed; it rejects with the error of the opening. `undefined` for a store that is open, and
   * for one the host did not open, so a call on an open store gives no turn back.
   */
  get gate(): Promise<void> | undefined {
    return this._late === undefined ? undefined : this.openLate(this._late);
  }

  /** Opens a store attached after the host opened; until that succeeds the calls wait (`gate`). */
  async openLate(store: RunStore): Promise<void> {
    this._late = store;
    await this.open(store);
    if (this._late === store) {
      this._late = undefined;
    }
  }

  /** Ends the watch: no store attached from here on is opened, and no failed one again. */
  close(): void {
    this.watch.unwatch();
    this._late = undefined;
  }

  /** Opens `store` (its `open`, when it has one) unless it was opened already. */
  open(store: RunStore): Promise<void> {
    if (this._store === store && this._opening !== undefined) {
      return this._opening;
    }
    const opening = Promise.resolve().then(() => store.open?.());
    this._store = store;
    this._opening = opening;
    opening.catch(() => {
      if (this._opening === opening) {
        this._opening = undefined;
      }
    });
    return opening;
  }
}

/**
 * The opening of the engine's run store, done by `FlowEngineHost`.
 * @internal
 */
export const runStoreOpening = new RunStoreOpening();
