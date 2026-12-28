import {
  type HookCall,
  Injectable,
  logger,
  OnDrain,
  OnReady,
  OnShutdown,
  OnVerify,
} from '@leyyo/core';
import { FlowHost } from '@leyyo/flow';
import { engineHost } from './engine-host.ts';
import { FlowTriggerHost } from './flow-triggers.ts';
import {
  flowBlueprintStores,
  flowRunStores,
  flowTableStores,
  flowTaskStores,
} from './flow-stores.ts';
import { runStoreOpening } from './run-store-opening.ts';
import type { RunStore } from './run-types.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('FlowEngineHost'));
/** The watch of the run store `main` (`createAttachWatch` of `@leyyo/core`). */
const watch = runStoreOpening.watch;
/** The most the drain keeps back of the hook's budget, so the hook ends before its budget does. */
const DRAIN_MARGIN_MS = 1_000;

/**
 * Checks the stores of the engine and opens its run store when the application gets ready,
 * before the recovery of `@leyyo/flow` (`FlowHost`) and the triggers (`FlowTriggerHost`) use it: a
 * memory store attached outside `development` and `test` without a reason, or a run store that
 * cannot run (a records store whose tables are missing in staging and production), stops the
 * start there. A memory `main` made later, by the first call that needs it, is checked when it is
 * made. A run store `main` attached after `open` ran (inside a ready hook that runs after it, or
 * while the application runs) is opened as it is attached. At the drain it ends the driving of
 * runs. Joins the application when the package is imported.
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
    engineHost.get().resume();
    for (const stores of [flowRunStores, flowBlueprintStores, flowTaskStores, flowTableStores]) {
      stores.checkMemory();
    }
    const runs = flowRunStores.find();
    // From here on a run store `main` is opened as it is attached (record-39); one host watches.
    runStoreOpening.close();
    watch.begin();
    watch.watch(this._openLate);
    if (runs !== undefined) {
      await runStoreOpening.open(runs);
    }
  }

  /**
   * Waits for a run store `main` attached after `open` inside the start, whose opening began as
   * it was attached: one that cannot open stops the start here, as in `open`. One attached while
   * the application runs is opened at once and its failure logged as an error; a call that waited
   * for it fails with that error, and the next call opens it again.
   * @throws {unknown} what the open of the store threw.
   */
  @OnVerify()
  async openLate(): Promise<void> {
    await watch.settle();
  }

  /**
   * Stops driving runs once the triggers stopped, before the recovery does: no step begins any
   * more, the running ones are waited for within the hook's budget less a margin (a tenth, at most
   * 1 s; no limit on a direct call or a budget of `0`), and every run is let go for another pod. A
   * step that does not end in time keeps the lease of its run, so no pod runs it a second time
   * while this process still lives.
   */
  @OnDrain({ after: [FlowTriggerHost], before: [FlowHost] })
  async drain(call?: HookCall): Promise<void> {
    const budgetMs = call?.timeoutMs ?? 0;
    const marginMs = Math.min(DRAIN_MARGIN_MS, Math.ceil(budgetMs / 10));
    await engineHost.get().drain(budgetMs > 0 ? Math.max(1, budgetMs - marginMs) : undefined);
  }

  /** Ends the watch: a run store attached from here on is not opened. */
  @OnShutdown()
  close(): void {
    runStoreOpening.close();
  }

  /**
   * Opens a run store `main` attached after `open`, once, as `open` does. A field, so one function
   * is watched however often the host starts.
   */
  private readonly _openLate = (store: RunStore): void => {
    watch.late(runStoreOpening.openLate(store), (e) => {
      log.error('a run store attached after the start failed to open', e);
    });
  };
}
