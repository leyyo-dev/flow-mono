import { DeveloperError } from '@leyyo/core';
import { flowRunStores } from '@leyyo/flow-engine';
import {
  recordsRunStore,
  type RecordsRunStore,
  type RecordsRunStoreOptions,
} from './records-run-store.ts';

/** Where the runs are kept on `@leyyo/record`: the record store and the creation of the tables. */
export type FlowRunRecordsOptions = RecordsRunStoreOptions;

/**
 * The setup of the run store of the flow engine on the system records of `@leyyo/record`:
 * `FlowRunRecords.create().configure({ store: 'main' }).attach()`; then the engine keeps its runs
 * in that record store. The engine runs on the run store `main` (`flowRunStores`).
 */
export class FlowRunRecords {
  private _options: FlowRunRecordsOptions | undefined;

  private constructor(private readonly _name: string) {}

  /** Starts the setup of the run store of a name (`main` by default). */
  static create(name = 'main'): FlowRunRecords {
    return new FlowRunRecords(name);
  }

  /**
   * Names the record store, and whether `open` creates the tables.
   * @throws {DeveloperError} `leyyo.flow.records.configured` when called twice.
   */
  configure(options: FlowRunRecordsOptions): this {
    if (this._options !== undefined) {
      throw new DeveloperError(
        'leyyo.flow.records.configured',
        `The run store ${this._name} is configured`,
        { name: this._name, fix: 'Call configure once per setup.' },
      );
    }
    this._options = options;
    return this;
  }

  /**
   * Adds the store to the engine (`flowRunStores.attach(name, store)`); `FlowEngineHost` opens it
   * when the application gets ready, and the record store is found then.
   * @throws {DeveloperError} `leyyo.flow.records.not-configured` without `configure`, and the
   * errors of `flowRunStores.attach`.
   */
  attach(): RecordsRunStore {
    const options = this._options;
    if (options === undefined) {
      throw new DeveloperError(
        'leyyo.flow.records.not-configured',
        `The run store ${this._name} names no record store`,
        {
          name: this._name,
          fix: `FlowRunRecords.create('${this._name}').configure({ store: 'main' }).attach()`,
        },
      );
    }
    const store = recordsRunStore(options);
    flowRunStores.attach(this._name, store);
    return store;
  }
}
