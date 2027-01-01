import { flowBlueprintStores, type BlueprintStore } from '@leyyo/flow-engine';
import {
  entityBlueprintStore,
  prepareBlueprints,
  type EntityFlowStorage,
} from './entity-blueprint-store.ts';
import { SetupOptions } from './setup-options.ts';

/**
 * The setup of the blueprint store of the flow engine on entities:
 * `FlowBlueprintEntity.create().configure({ store: 'main' }).attach()`; then the engine keeps the
 * blueprints of its runs in that record store (`leyyo_flow_blueprints`), where `flowBlueprints` keeps
 * their drafts and status. The engine runs on the blueprint store `main` (`flowBlueprintStores`).
 */
export class FlowBlueprintEntity {
  private readonly _options: SetupOptions<EntityFlowStorage>;

  private constructor(private readonly _name: string) {
    this._options = new SetupOptions(_name, 'blueprint', 'FlowBlueprintEntity');
  }

  /** Starts the setup of the blueprint store of a name (`main` by default). */
  static create(name = 'main'): FlowBlueprintEntity {
    return new FlowBlueprintEntity(name);
  }

  /**
   * Names the record store and the collection of the blueprints (`leyyo_flow_blueprints` by default).
   * @throws {DeveloperError} `leyyo.flow.entity.configured` when called twice.
   */
  configure(options: EntityFlowStorage): this {
    this._options.set(options);
    return this;
  }

  /**
   * Adds the store to `flowBlueprintStores` under the setup's name and answers it. Its collection
   * is known to `leyyo run entity.schema` from here on.
   * @throws {DeveloperError} `leyyo.flow.entity.not-configured` without `configure`, and the
   * errors of `flowBlueprintStores.attach`; `leyyo.flow.entity.second-place` when the blueprints are
   * kept in another store or collection already.
   */
  attach(): BlueprintStore {
    const options = this._options.get();
    const store = flowBlueprintStores.attach(this._name, entityBlueprintStore(options));
    prepareBlueprints(options);
    return store;
  }
}
