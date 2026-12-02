import { Injectable, OnReady } from '@leyyo/core';
import { FlowHost } from '@leyyo/flow';
import { engineHost } from './engine-host.ts';
import { FlowTriggerHost } from './flow-triggers.ts';
import { runStoreOpening } from './run-store-opening.ts';

/**
 * Opens the run store of the engine (its `open`, when it has one) when the application gets
 * ready, before the recovery of `@leyyo/flow` (`FlowHost`) and the triggers (`FlowTriggerHost`)
 * use it: a store that cannot run (a records store whose tables are missing in staging and
 * production) stops the start there. Joins the application when the package is imported.
 */
@Injectable()
export class FlowEngineHost {
  /**
   * Opens the run store, once per store attached.
   * @throws {DeveloperError} The errors of the store's `open`: for `@leyyo/flow-records`,
   * `leyyo.entity.records.missing-collection` when its tables are not made (staging and
   * production before `leyyo run core.schema`), `leyyo.entity.store.not-found`.
   */
  @OnReady({ before: [FlowHost, FlowTriggerHost] })
  open(): Promise<void> {
    return runStoreOpening.open(engineHost.get().runs());
  }
}
