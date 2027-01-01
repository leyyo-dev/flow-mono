import { flowTableStores } from '@leyyo/flow-engine';
import {
  entityTableStore,
  prepareTables,
  type EntityTableStorage,
  type EntityTableStore,
} from './entity-table-store.ts';
import { SetupOptions } from './setup-options.ts';

/**
 * The setup of the store of the named tables on entities:
 * `FlowTableEntity.create().configure({ store: 'main' }).attach()`, which answers the store to save
 * tables with (`save(ref, table)`); `Lookup` and `DecisionTable` read the table store `main`
 * (`flowTableStores`).
 */
export class FlowTableEntity {
  private readonly _options: SetupOptions<EntityTableStorage>;

  private constructor(private readonly _name: string) {
    this._options = new SetupOptions(_name, 'table', 'FlowTableEntity');
  }

  /** Starts the setup of the table store of a name (`main` by default). */
  static create(name = 'main'): FlowTableEntity {
    return new FlowTableEntity(name);
  }

  /**
   * Names the record store and the collection of the tables (`leyyo_flow_tables` by default).
   * @throws {DeveloperError} `leyyo.flow.entity.configured` when called twice.
   */
  configure(options: EntityTableStorage): this {
    this._options.set(options);
    return this;
  }

  /**
   * Adds the store to `flowTableStores` under the setup's name and answers it. Its collection is
   * known to `leyyo run entity.schema` from here on.
   * @throws {DeveloperError} `leyyo.flow.entity.not-configured` without `configure`, and the
   * errors of `flowTableStores.attach`; `leyyo.flow.entity.second-place` when the tables are kept in
   * another store or collection already.
   */
  attach(): EntityTableStore {
    const options = this._options.get();
    const store = entityTableStore(options);
    flowTableStores.attach(this._name, store);
    prepareTables(options);
    return store;
  }
}
