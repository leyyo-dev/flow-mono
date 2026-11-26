import { Injectable, logger, OnBootstrap } from '@leyyo/core';
import { sagaReplies } from './saga-reply.ts';
import { sagas } from './sagas.ts';

const log = logger.named('leyyo.flow.saga.SagaHost');

/**
 * Puts the sagas into the lifecycle: the repositories of the runs and of the kept early replies
 * are made at bootstrap (so `leyyo run entity.schema` plans their collections). The recovery of the runs whose driver died is
 * `FlowHost` of `@leyyo/flow`, which runs it with the other kinds of flow runs. Joins the
 * application when the package is imported. Never call it yourself.
 */
@Injectable()
export class SagaHost {
  /** Makes the repository of the runs. */
  @OnBootstrap()
  prepare(): Promise<void> {
    const { store, collection } = sagas.runs.storage;
    // The kept early replies too, so the schema plans their collection.
    sagaReplies.prepare();
    log.debug('saga runs kept', { store, collection });
    return Promise.resolve();
  }
}
