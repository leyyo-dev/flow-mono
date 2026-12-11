import { flowTaskStores } from './flow-stores.ts';
import type { FlowTask, TaskStore } from './task-types.ts';

/** The task store `main` the tasks and the Task node share (`flowTaskStores`). */
class TaskBook {
  /** The task store `main`; a memory one is made when none is attached. */
  get store(): TaskStore {
    return flowTaskStores.get();
  }

  /** Opens the task of a node's visit once; a step tried again finds it. Answers whether it opened. */
  async open(task: FlowTask): Promise<boolean> {
    if ((await this.store.find(task.id)) !== undefined) {
      return false;
    }
    await this.store.insert(task);
    return true;
  }
}

/**
 * The shared task store.
 * @internal
 */
export const taskBook = new TaskBook();
