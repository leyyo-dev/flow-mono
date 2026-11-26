import { TaskChangedError } from './errors/task-changed.error.ts';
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

  async update(task: FlowTask): Promise<FlowTask> {
    const stored = await this.find(task.id);
    if (stored?.revision !== task.revision) {
      throw new TaskChangedError({ id: task.id, revision: task.revision });
    }
    const next: FlowTask = { ...task, revision: task.revision + 1 };
    this._tasks.set(task.id, JSON.stringify(next));
    return next;
  }

  findOpen(
    actor: TaskActor,
    page: { readonly limit: number; readonly offset: number },
  ): Promise<TaskPage> {
    const open = [...this._tasks.values()]
      .map((json) => JSON.parse(json) as FlowTask)
      .filter((t) => t.status === 'open' && this._isFor(t, actor))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return Promise.resolve({
      items: open.slice(page.offset, page.offset + page.limit),
      pagination: { limit: page.limit, offset: page.offset, total: open.length },
    });
  }

  private _isFor(task: FlowTask, actor: TaskActor): boolean {
    const { users = [], roles = [], groups = [] } = task.assignees;
    return (
      users.includes(actor.user) ||
      roles.some((r) => actor.roles?.includes(r) === true) ||
      groups.some((g) => actor.groups?.includes(g) === true)
    );
  }
}

/** Tasks in memory: `flowTasks.use(memoryTaskStore())`, the default. */
export function memoryTaskStore(): TaskStore {
  return new MemoryTaskStore();
}
