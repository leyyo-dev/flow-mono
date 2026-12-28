import { logger } from '@leyyo/core';
import type { TaskLogKind } from './task-log-kind.ts';
import type { FlowTask, TaskLogEntry } from './task-types.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('TaskLog'));

/** What the application does with an entry of a task's log: writes it to its history. */
type LogCallback = (task: FlowTask, entry: TaskLogEntry) => void | Promise<void>;

/**
 * Who did what to a task: every change adds an entry to the task's `log`, and the application's
 * callbacks (`flowTasks.onLogged`) get it once the change is written.
 * @internal
 */
class TaskLog {
  private readonly _callbacks: LogCallback[] = [];

  on(callback: LogCallback): void {
    this._callbacks.push(callback);
  }

  $testReset(): void {
    this._callbacks.length = 0;
  }

  /** The task with an entry added. */
  add(task: FlowTask, kind: TaskLogKind, user?: string, detail?: string): FlowTask {
    const entry: TaskLogEntry = {
      at: new Date().toISOString(),
      kind,
      ...(user === undefined ? {} : { user }),
      ...(detail === undefined ? {} : { detail }),
    };
    return { ...task, log: [...(task.log ?? []), entry] };
  }

  /** Hands the entries a write added (`after` beyond `before`) to the callbacks. */
  async written(before: FlowTask | undefined, after: FlowTask): Promise<void> {
    const entries = (after.log ?? []).slice(before?.log?.length ?? 0);
    for (const entry of entries) {
      for (const callback of this._callbacks) {
        try {
          await callback(after, entry);
        } catch (e) {
          log.warn('a callback of a task log failed', e, { task: after.id, kind: entry.kind });
        }
      }
    }
  }
}

/**
 * The log of the tasks.
 * @internal
 */
export const taskLog = new TaskLog();
