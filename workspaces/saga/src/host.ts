import { type HookCall, Injectable, logger, OnBootstrap, OnDrain } from '@leyyo/core';
import { FlowHost } from '@leyyo/flow';
import { sagaDrives } from './saga-drives.ts';
import { sagaReplies } from './saga-reply.ts';
import { sagas } from './sagas.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('SagaHost'));
/** The most the drain keeps back of the hook's budget, so the hook ends before its budget does. */
const DRAIN_MARGIN_MS = 1_000;

/**
 * Puts the sagas into the lifecycle: the repositories of the runs and of the kept early replies
 * are made at bootstrap (so `leyyo run entity.schema` plans their collections). The recovery of the runs whose driver died is
 * `FlowHost` of `@leyyo/flow`, which runs it with the other kinds of flow runs. At the
 * drain it ends the driving of runs. Joins the application when the package is imported. Never call
 * it yourself.
 */
@Injectable()
export class SagaHost {
  /** Makes the repository of the runs. */
  @OnBootstrap()
  prepare(): Promise<void> {
    sagaDrives.resume();
    const { store, collection } = sagas.runs.storage;
    // The kept early replies too, so the schema plans their collection.
    sagaReplies.prepare();
    log.debug('saga runs kept', { store, collection });
    return Promise.resolve();
  }

  /**
   * Stops driving runs before the recovery stops: no step begins any more, the running ones are
   * waited for within the hook's budget less a margin (a tenth, at most 1 s; no limit on a direct
   * call or a budget of `0`), and every run is let go for another pod. A step that does not end in
   * time keeps the lease of its run, so no pod sends its command a second time while this process
   * still lives.
   */
  @OnDrain({ before: [FlowHost] })
  async drain(call?: HookCall): Promise<void> {
    const budgetMs = call?.timeoutMs ?? 0;
    const marginMs = Math.min(DRAIN_MARGIN_MS, Math.ceil(budgetMs / 10));
    await sagaDrives.drain(budgetMs > 0 ? Math.max(1, budgetMs - marginMs) : undefined);
  }
}
