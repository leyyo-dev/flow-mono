import { Injectable, OnReady } from '@leyyo/core';
import { FlowHost } from '@leyyo/flow';
import { FlowTriggerHost } from './flow-triggers.ts';
import {
  flowBlueprintStores,
  flowRunStores,
  flowTableStores,
  flowTaskStores,
} from './flow-stores.ts';
import { runStoreOpening } from './run-store-opening.ts';

/**
 * Checks the stores of the engine and opens its run store when the application gets ready,
 * before the recovery of `@leyyo/flow` (`FlowHost`) and the triggers (`FlowTriggerHost`) use it: a
 * memory store attached outside `development` and `test` without a reason, or a run store that
 * cannot run (a records store whose tables are missing in staging and production), stops the
 * start there. A memory `main` made later, by the first call that needs it, is checked when it is
 * made. Joins the application when the package is imported.
 */
@Injectable()
export class FlowEngineHost {
  /**
   * Checks the memory stores of every kind and opens the attached run store `main`, once per store.
   * @throws {DeveloperError} `leyyo.flow.engine.memory-refused`; the errors of the store's `open`:
   * for `@leyyo/flow-records`, `leyyo.record.missing-collection` when its tables are not made
   * (staging and production before `leyyo run core.schema`), `leyyo.record.store.not-found`.
   */
  @OnReady({ before: [FlowHost, FlowTriggerHost] })
  async open(): Promise<void> {
    for (const stores of [flowRunStores, flowBlueprintStores, flowTaskStores, flowTableStores]) {
      stores.checkMemory();
    }
    const runs = flowRunStores.find();
    if (runs !== undefined) {
      await runStoreOpening.open(runs);
    }
  }
}
