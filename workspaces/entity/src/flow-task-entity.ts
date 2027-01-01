import { flowTaskStores, type TaskStore } from '@leyyo/flow-engine';
import { entityTaskStore, prepareTasks, type EntityTaskStorage } from './entity-task-store.ts';
import { SetupOptions } from './setup-options.ts';

/**
 * The setup of the store of the human tasks on entities:
 * `FlowTaskEntity.create().configure({ store: 'main' }).attach()`; then `flowTasks` and the `Task`
 * node keep the tasks in that record store (`leyyo_flow_tasks`). They run on the task store `main`
 * (`flowTaskStores`).
 */
export class FlowTaskEntity {
  private readonly _options: SetupOptions<EntityTaskStorage>;

  private constructor(private readonly _name: string) {
    this._options = new SetupOptions(_name, 'task', 'FlowTaskEntity');
  }

  /** Starts the setup of the task store of a name (`main` by default). */
  static create(name = 'main'): FlowTaskEntity {
    return new FlowTaskEntity(name);
  }

  /**
   * Names the record store and the collection of the tasks (`leyyo_flow_tasks` by default).
   * @throws {DeveloperError} `leyyo.flow.entity.configured` when called twice.
   */
  configure(options: EntityTaskStorage): this {
    this._options.set(options);
    return this;
  }

  /**
   * Adds the store to `flowTaskStores` under the setup's name and answers it. Its collection is
   * known to `leyyo run entity.schema` from here on.
   * @throws {DeveloperError} `leyyo.flow.entity.not-configured` without `configure`, and the
   * errors of `flowTaskStores.attach`; `leyyo.flow.entity.second-place` when the tasks are kept in
   * another store or collection already.
   */
  attach(): TaskStore {
    const options = this._options.get();
    const store = flowTaskStores.attach(this._name, entityTaskStore(options));
    prepareTasks(options);
    return store;
  }
}
