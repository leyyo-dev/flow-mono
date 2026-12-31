import { DeveloperError } from '@leyyo/core';
import type { SagaStorage } from './run-store.ts';
import { sagas } from './sagas.ts';

/** Where the runs of the sagas are kept on a record store of `@leyyo/entity`. */
export type SagaRunEntityOptions = SagaStorage;

/**
 * The setup of the run store of the sagas on a record store (`docs/stores.md` of
 * leyyo/common-mono): `SagaRunEntity.create().configure({ store: 'orders' }).attach()`. The sagas
 * keep their runs in one store, `main`; without one attached they use the record store `main`, the
 * collection `leyyo_saga_runs` and the outbox
 * `leyyo_broker_outbox`.
 */
export class SagaRunEntity {
  private _options: SagaRunEntityOptions | undefined;

  private constructor(private readonly _name: string) {}

  /** Starts the setup of the run store of a name; the sagas take only `main`. */
  static create(name = 'main'): SagaRunEntity {
    return new SagaRunEntity(name);
  }

  /**
   * Names the record store, the collection of the runs and the outbox collection of the end events.
   * @throws {DeveloperError} `leyyo.flow.saga.entity.configured` when called twice.
   */
  configure(options: SagaRunEntityOptions): this {
    if (this._options !== undefined) {
      throw new DeveloperError(
        'leyyo.flow.saga.entity.configured',
        `The saga run store ${this._name} is configured`,
        {
          name: this._name,
          fix: 'Call configure once per setup.',
        },
      );
    }
    this._options = { ...options };
    return this;
  }

  /**
   * Hands the store to the sagas (`sagas.attach`), before the application starts.
   * @throws {DeveloperError} `leyyo.flow.saga.entity.not-configured` without `configure`, and the
   * errors of `sagas.attach`.
   */
  attach(): void {
    const options = this._options;
    if (options === undefined) {
      throw new DeveloperError(
        'leyyo.flow.saga.entity.not-configured',
        `The saga run store ${this._name} names no record store`,
        {
          name: this._name,
          fix: `SagaRunEntity.create('${this._name}').configure({ store: 'main' }).attach()`,
        },
      );
    }
    sagas.attach(this._name, options);
  }
}
