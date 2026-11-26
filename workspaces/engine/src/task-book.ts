import { memoryTaskStore } from './memory-task-store.ts';
import type { FlowTask, TaskStore } from './task-types.ts';

/** The task store the tasks and the Task node share; one in memory until one is attached. */
class TaskBook {
  store: TaskStore = memoryTaskStore();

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
