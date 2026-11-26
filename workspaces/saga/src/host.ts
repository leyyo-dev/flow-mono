import { Injectable, logger, OnBootstrap } from '@leyyo/core';
import { sagas } from './sagas.ts';

const log = logger.named('leyyo.flow.saga.SagaHost');

/**
 * Puts the sagas into the lifecycle: the repository of the runs is made at bootstrap (so
 * `leyyo run entity.schema` plans its collection). The recovery of the runs whose driver died is
 * `FlowHost` of `@leyyo/flow`, which runs it with the other kinds of flow runs. Joins the
 * application when the package is imported. Never call it yourself.
 */
@Injectable()
export class SagaHost {
  /** Makes the repository of the runs. */
  @OnBootstrap()
  prepare(): Promise<void> {
    const { store, collection } = sagas.runs.storage;
    log.debug('saga runs kept', { store, collection });
    return Promise.resolve();
  }
}
