import { InvalidValueError, ValidationError } from '@leyyo/core';
import type { FlowDelayer } from '@leyyo/flow';
import { engineHost } from './engine-host.ts';
import { TaskAnsweredError } from './errors/task-answered.error.ts';
import { TaskChangedError } from './errors/task-changed.error.ts';
import { TaskClosedError } from './errors/task-closed.error.ts';
import { TaskNotAssignedError } from './errors/task-not-assigned.error.ts';
import { TaskNotFoundError } from './errors/task-not-found.error.ts';
import { TaskRequesterError } from './errors/task-requester.error.ts';
import { jsonSchemas } from './json-schemas.ts';
import { memoryTaskStore } from './memory-task-store.ts';
import { taskBook } from './task-book.ts';
import { taskRights } from './task-rights.ts';
import { taskTimers } from './task-timers.ts';
import { taskLog } from './task-log.ts';
import type { TaskCalendar } from './task-calendar.ts';
import type {
  FlowTask,
  FlowTasks,
  TaskActor,
  TaskAnswer,
  TaskLogEntry,
  TaskPage,
  TaskStore,
} from './task-types.ts';
import { waitEnds } from './wait-ends.ts';

/**
 * The signal a task's node waits for; its key is the task id.
 * @internal
 */
export const TASK_SIGNAL = 'leyyo.flow.task';
const TRIES = 5;
const LIMIT = 20;
const MAX_LIMIT = 100;

class FlowTasksImpl implements FlowTasks {
  constructor() {
    // A deadline that passed expires the task (its node goes on by `timeout`); a run that is over
    // cancels it.
    waitEnds.on(TASK_SIGNAL, async (wait, end) => {
      if (wait.signal !== undefined) {
        await this._close(wait.signal.key, end === 'time' ? 'expired' : 'cancelled');
      }
    });
  }

  use(store: TaskStore): void {
    taskBook.store = store;
  }

  find(id: string): Promise<FlowTask | undefined> {
    return taskBook.store.find(id);
  }

  mayAnswer(task: FlowTask, actor: TaskActor): boolean {
    return taskRights.refusalOf(task, actor) === undefined;
  }

  inbox(
    actor: TaskActor,
    page: { readonly limit?: number; readonly offset?: number } = {},
  ): Promise<TaskPage> {
    const limit = Math.min(Math.max(Math.trunc(page.limit ?? LIMIT), 1), MAX_LIMIT);
    const offset = Math.max(Math.trunc(page.offset ?? 0), 0);
    return taskBook.store.findOpen(actor, { limit, offset });
  }

  async complete(
    id: string,
    actor: TaskActor,
    button: string,
    data: Readonly<Record<string, unknown>> = {},
  ): Promise<FlowTask> {
    let port: string | undefined;
    let answer: TaskAnswer | undefined;
    const done = await this._change(id, async (task) => {
      this._mayAct(task, actor);
      if (task.answers.some((a) => a.user === actor.user)) {
        throw new TaskAnsweredError({ id, user: actor.user });
      }
      await this._checkData(task, button, data);
      answer = { user: actor.user, button, data, at: new Date().toISOString() };
      const answers = [...task.answers, answer];
      port = this._decide(task, answer, answers);
      const answered = taskLog.add({ ...task, answers }, 'answered', actor.user, button);
      return port === undefined
        ? answered
        : taskLog.add(
            { ...answered, status: 'done', result: port, closedAt: answer.at },
            'done',
            undefined,
            port,
          );
    });
    if (port !== undefined && answer !== undefined) {
      await engineHost.answer(
        done.run,
        { name: TASK_SIGNAL, key: id },
        { ...answer, answers: done.answers },
        port,
      );
    }
    return done;
  }

  claim(id: string, actor: TaskActor): Promise<FlowTask> {
    return this._change(id, (task) => {
      this._mayAct(task, actor);
      return Promise.resolve(
        taskLog.add({ ...task, claimedBy: actor.user }, 'claimed', actor.user),
      );
    });
  }

  release(id: string, actor: TaskActor): Promise<FlowTask> {
    return this._change(id, (task) => {
      this._mayAct(task, actor);
      return Promise.resolve(taskLog.add(this._unclaimed(task), 'released', actor.user));
    });
  }

  delegate(id: string, actor: TaskActor, to: string): Promise<FlowTask> {
    return this._change(id, (task) => {
      this._mayAct(task, actor);
      const users = (task.assignees.users ?? []).filter((u) => u !== actor.user);
      const handed: FlowTask = {
        ...this._unclaimed(task),
        assignees: { ...task.assignees, users: [...users, to] },
        handedOff: [...(task.handedOff ?? []).filter((u) => u !== to), actor.user],
      };
      return Promise.resolve(taskLog.add(handed, 'delegated', actor.user, to));
    });
  }

  async cancel(id: string): Promise<FlowTask> {
    const cancelled = await this._change(id, (task) =>
      Promise.resolve(this._closed(task, 'cancelled')),
    );
    await engineHost.answer(
      cancelled.run,
      { name: TASK_SIGNAL, key: id },
      { cancelledAt: cancelled.closedAt },
      'cancelled',
    );
    return cancelled;
  }

  useDelayer(delayer: FlowDelayer): void {
    taskTimers.use(delayer);
  }

  useCalendar(calendar: TaskCalendar): void {
    taskTimers.calendar = calendar;
  }

  onLogged(callback: (task: FlowTask, entry: TaskLogEntry) => void | Promise<void>): void {
    taskLog.on(callback);
  }

  wake(target: string, at: string): Promise<void> {
    return taskTimers.wake(target, at);
  }

  onRemind(callback: (task: FlowTask) => void | Promise<void>): void {
    taskTimers.onRemind(callback);
  }

  onEscalate(callback: (task: FlowTask) => void | Promise<void>): void {
    taskTimers.onEscalate(callback);
  }

  async snooze(id: string, actor: TaskActor, delayMs: number): Promise<FlowTask> {
    if (!Number.isSafeInteger(delayMs) || delayMs < 1) {
      throw ValidationError.of([
        new InvalidValueError({
          path: '$.delayMs',
          reason: 'a whole number of milliseconds from 1',
        }),
      ]);
    }
    const task = await this.find(id);
    if (task === undefined) {
      throw new TaskNotFoundError({ id });
    }
    if (task.status !== 'open') {
      throw new TaskClosedError({ id, status: task.status });
    }
    this._mayAct(task, actor);
    const snoozed = await taskTimers.snooze(
      taskLog.add(task, 'snoozed', actor.user),
      taskTimers.calendar.add(new Date(), delayMs).toISOString(),
    );
    await taskLog.written(task, snoozed);
    return snoozed;
  }

  $testReset(): void {
    taskBook.store = memoryTaskStore();
    taskTimers.$testReset();
    taskLog.$testReset();
  }

  /** The task without its claim. */
  private _unclaimed(task: FlowTask): FlowTask {
    return Object.fromEntries(
      Object.entries(task).filter(([key]) => key !== 'claimedBy'),
    ) as unknown as FlowTask;
  }

  /** Closes an open task without moving its run (the engine moves it); a closed one stays. */
  private async _close(id: string, status: 'expired' | 'cancelled'): Promise<void> {
    const task = await taskBook.store.find(id);
    if (task?.status === 'open') {
      await this._change(id, (t) => Promise.resolve(this._closed(t, status)));
    }
  }

  private _closed(task: FlowTask, status: 'expired' | 'cancelled'): FlowTask {
    const result = status === 'expired' ? 'timeout' : 'cancelled';
    return taskLog.add({ ...task, status, result, closedAt: new Date().toISOString() }, status);
  }

  /** Reads the open task, changes it and writes it; another write first means another try. */
  private async _change(
    id: string,
    next: (task: FlowTask) => Promise<FlowTask>,
  ): Promise<FlowTask> {
    for (let attempt = 1; ; attempt++) {
      const task = await taskBook.store.find(id);
      if (task === undefined) {
        throw new TaskNotFoundError({ id });
      }
      if (task.status !== 'open') {
        throw new TaskClosedError({ id, status: task.status });
      }
      try {
        const written = await taskBook.store.update(await next(task));
        await taskLog.written(task, written);
        return written;
      } catch (e) {
        if (!(e instanceof TaskChangedError) || attempt >= TRIES) {
          throw e;
        }
      }
    }
  }

  /** The actor is an assignee, did not ask for it, and nobody else holds it. */
  private _mayAct(task: FlowTask, actor: TaskActor): void {
    const refusal = taskRights.refusalOf(task, actor);
    if (refusal === 'not-assigned') {
      throw new TaskNotAssignedError({ id: task.id, user: actor.user });
    }
    if (refusal === 'requester') {
      throw new TaskRequesterError({ id: task.id, user: actor.user });
    }
  }

  /** The button exists, the data fits the form, and the button's own fields are given. */
  private async _checkData(
    task: FlowTask,
    button: string,
    data: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const spec = task.buttons.find((b) => b.name === button);
    if (spec === undefined) {
      throw ValidationError.of([
        new InvalidValueError({ path: '$.button', reason: `the task has no button ${button}` }),
      ]);
    }
    if (task.form !== undefined) {
      await jsonSchemas.check(task.form, data);
    }
    const missing = (spec.required ?? []).filter((f) => data[f] === undefined || data[f] === '');
    if (missing.length > 0) {
      throw ValidationError.of(
        missing.map(
          (f) =>
            new InvalidValueError({ path: `$.${f}`, reason: `required by the button ${button}` }),
        ),
      );
    }
  }

  /** The port the answers decide: a decisive button at once, else a button that reached the quorum. */
  private _decide(
    task: FlowTask,
    answer: TaskAnswer,
    answers: readonly TaskAnswer[],
  ): string | undefined {
    if (task.decisive.includes(answer.button)) {
      return answer.button;
    }
    const count = answers.filter((a) => a.button === answer.button).length;
    return count >= task.quorum ? answer.button : undefined;
  }
}

/** Human tasks: `flowTasks.inbox(actor)`, `flowTasks.complete(id, actor, 'approve', data)`. */
export const flowTasks: FlowTasks = new FlowTasksImpl();
