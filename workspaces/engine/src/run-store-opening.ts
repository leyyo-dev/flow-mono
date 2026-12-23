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
