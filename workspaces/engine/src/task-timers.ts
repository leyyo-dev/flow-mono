import { logger } from '@leyyo/core';
import { timerDelayer, type FlowDelayer } from '@leyyo/flow';
import { TaskChangedError } from './errors/task-changed.error.ts';
import { taskBook } from './task-book.ts';
import { clockCalendar, type TaskCalendar } from './task-calendar.ts';
import { taskLog } from './task-log.ts';
import type { FlowTask, TaskAssignees } from './task-types.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('TaskTimers'));
const PREFIX = 'task:';
const TRIES = 5;

/** What the application does when a task reminds its people or escalates. */
type TaskCallback = (task: FlowTask) => void | Promise<void>;

/**
 * The timers of the open tasks: reminders every `remindMs` until the deadline (moved by
 * `snooze`), and escalations that add assignees after `afterMs`. They run on a delayer: timers of
 * this process by default, delayed jobs on entities (`delayedDelayer`) in production.
 * @internal
 */
class TaskTimers {
  /** How working time passes for the tasks; wall-clock time by default. */
  calendar: TaskCalendar = clockCalendar;
  private _delayer: FlowDelayer = timerDelayer((target, at) => this.wake(target, at));
  private readonly _remind: TaskCallback[] = [];
  private readonly _escalate: TaskCallback[] = [];

  use(delayer: FlowDelayer): void {
    this._delayer = delayer;
  }

  onRemind(callback: TaskCallback): void {
    this._remind.push(callback);
  }

  onEscalate(callback: TaskCallback): void {
    this._escalate.push(callback);
  }

  $testReset(): void {
    this._delayer = timerDelayer((target, at) => this.wake(target, at));
    this._remind.length = 0;
    this._escalate.length = 0;
    this.calendar = clockCalendar;
  }

  /** Schedules the first reminder and every escalation of a task just opened. */
  async plan(task: FlowTask): Promise<void> {
    if (task.nextRemindAt !== undefined) {
      await this._delayer.schedule(`${PREFIX}${task.id}:remind`, task.nextRemindAt);
    }
    const created = new Date(task.createdAt);
    for (const [index, step] of (task.escalations ?? []).entries()) {
      const at = this.calendar.add(created, step.afterMs).toISOString();
      await this._delayer.schedule(`${PREFIX}${task.id}:escalate:${String(index)}`, at);
    }
  }

  /** Moves the next reminder of a task to `at`. */
  async snooze(task: FlowTask, at: string): Promise<FlowTask> {
    const moved = await taskBook.store.update({ ...task, nextRemindAt: at });
    await this._delayer.schedule(`${PREFIX}${task.id}:remind`, at);
    return moved;
  }

  /** Does what the timers of an open task had to do until `now`, when they were lost. */
  async catchUp(id: string, now: Date): Promise<void> {
    const task = await taskBook.store.find(id);
    if (task?.status !== 'open') {
      return;
    }
    const at = now.toISOString();
    if (task.nextRemindAt !== undefined && task.nextRemindAt <= at) {
      await this._remindAt(id, at);
    }
    const created = new Date(task.createdAt);
    for (const [index, step] of (task.escalations ?? []).entries()) {
      const isDue = this.calendar.add(created, step.afterMs).toISOString() <= at;
      if (isDue && task.escalatedSteps?.includes(index) !== true) {
        await this._escalateAt(id, index);
      }
    }
  }

  /** A timer of a task came: its reminder or an escalation; a task that is no longer open is left. */
  async wake(target: string, at: string): Promise<void> {
    if (!target.startsWith(PREFIX)) {
      return;
    }
    // A task id is a step key and holds colons: the kind is read from the end.
    const rest = target.slice(PREFIX.length);
    const escalation = /:escalate:(\d+)$/.exec(rest);
    if (rest.endsWith(':remind')) {
      await this._remindAt(rest.slice(0, -':remind'.length), at);
    } else if (escalation?.[1] !== undefined) {
      await this._escalateAt(rest.slice(0, escalation.index), Number(escalation[1]));
    }
  }

  private async _remindAt(id: string, at: string): Promise<void> {
    const task = await this._change(id, (t) => {
      if (t.nextRemindAt === undefined || t.nextRemindAt > at) {
        return undefined;
      }
      // A task without `remindMs` reminds once, when it was snoozed.
      const next =
        t.remindMs === undefined
          ? undefined
          : this.calendar.add(new Date(at), t.remindMs).toISOString();
      const isLast = next === undefined || (t.dueAt !== undefined && next >= t.dueAt);
      const rest = this._without(t, 'nextRemindAt');
      return {
        ...taskLog.add(rest, 'reminded'),
        reminded: (t.reminded ?? 0) + 1,
        ...(isLast ? {} : { nextRemindAt: next }),
      };
    });
    if (task === undefined) {
      return;
    }
    if (task.nextRemindAt !== undefined) {
      await this._delayer.schedule(`${PREFIX}${id}:remind`, task.nextRemindAt);
    }
    await this._call(this._remind, task);
  }

  private async _escalateAt(id: string, index: number): Promise<void> {
    const task = await this._change(id, (t) => {
      const step = t.escalations?.[index];
      const done = t.escalatedSteps ?? [];
      if (step === undefined || done.includes(index)) {
        return undefined;
      }
      return taskLog.add(
        {
          ...t,
          assignees: this._merge(t.assignees, step.assignees),
          escalated: done.length + 1,
          escalatedSteps: [...done, index],
        },
        'escalated',
        undefined,
        String(index),
      );
    });
    if (task !== undefined) {
      await this._call(this._escalate, task);
    }
  }

  /** Reads the open task and writes its change; another write first means another try. */
  private async _change(
    id: string,
    next: (task: FlowTask) => FlowTask | undefined,
  ): Promise<FlowTask | undefined> {
    for (let attempt = 1; attempt <= TRIES; attempt++) {
      const task = await taskBook.store.find(id);
      const changed = task?.status === 'open' ? next(task) : undefined;
      if (changed === undefined) {
        return undefined;
      }
      try {
        const written = await taskBook.store.update(changed);
        await taskLog.written(task, written);
        return written;
      } catch (e) {
        if (!(e instanceof TaskChangedError)) {
          throw e;
        }
      }
    }
    return undefined;
  }

  private async _call(callbacks: readonly TaskCallback[], task: FlowTask): Promise<void> {
    for (const callback of callbacks) {
      try {
        await callback(task);
      } catch (e) {
        log.warn('a callback of a task timer failed', e, { task: task.id });
      }
    }
  }

  private _merge(base: TaskAssignees, more: TaskAssignees): TaskAssignees {
    const join = (a: readonly string[] = [], b: readonly string[] = []): string[] => [
      ...new Set([...a, ...b]),
    ];
    return {
      users: join(base.users, more.users),
      roles: join(base.roles, more.roles),
      groups: join(base.groups, more.groups),
    };
  }

  private _without(task: FlowTask, key: keyof FlowTask): FlowTask {
    return Object.fromEntries(
      Object.entries(task).filter(([k]) => k !== key),
    ) as unknown as FlowTask;
  }
}

/**
 * The timers of the tasks.
 * @internal
 */
export const taskTimers = new TaskTimers();
