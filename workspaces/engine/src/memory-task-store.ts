import { TaskChangedError } from './errors/task-changed.error.ts';
import { taskRights } from './task-rights.ts';
import type { FlowTask, TaskActor, TaskPage, TaskStore } from './task-types.ts';

/** Tasks in the memory of one process: for tests and tasks that need not survive a restart. */
class MemoryTaskStore implements TaskStore {
  private readonly _tasks = new Map<string, string>();

  insert(task: FlowTask): Promise<void> {
    this._tasks.set(task.id, JSON.stringify(task));
    return Promise.resolve();
  }

  find(id: string): Promise<FlowTask | undefined> {
    const json = this._tasks.get(id);
    return Promise.resolve(json === undefined ? undefined : (JSON.parse(json) as FlowTask));
  }

  /** Reads and writes without a pause between, so two updates of one revision never both pass. */
  update(task: FlowTask): Promise<FlowTask> {
    const json = this._tasks.get(task.id);
    const stored = json === undefined ? undefined : (JSON.parse(json) as FlowTask);
    if (stored?.revision !== task.revision) {
      return Promise.reject(new TaskChangedError({ id: task.id, revision: task.revision }));
    }
    const next: FlowTask = { ...task, revision: task.revision + 1 };
    this._tasks.set(task.id, JSON.stringify(next));
    return Promise.resolve(next);
  }

  findOpen(
    actor: TaskActor,
    page: { readonly limit: number; readonly offset: number },
  ): Promise<TaskPage> {
    const open = [...this._tasks.values()]
      .map((json) => JSON.parse(json) as FlowTask)
      .filter((t) => t.status === 'open' && taskRights.refusalOf(t, actor) === undefined)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return Promise.resolve({
      items: open.slice(page.offset, page.offset + page.limit),
      pagination: { limit: page.limit, offset: page.offset, total: open.length },
    });
  }
}

/**
 * A new store of tasks in memory (`flowTaskStores.attachMemory()`).
 * @internal
 */
export function memoryTaskStore(): TaskStore {
  return new MemoryTaskStore();
}
