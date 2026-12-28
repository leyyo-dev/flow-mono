import { DeveloperError } from '@leyyo/core';
import type { JsonSchemaObject, LocalText, NodeJson } from '@leyyo/flow-types';
import { flowConnectors } from './flow-connectors.ts';
import { TASK_SIGNAL } from './flow-tasks.ts';
import { FQN } from './leyyo/namespace.ts';
import { taskBook } from './task-book.ts';
import type { TaskCalendar, TaskCalendarRef } from './task-calendar.ts';
import { taskCalendars } from './task-calendars.ts';
import { taskLog } from './task-log.ts';
import { taskTimers } from './task-timers.ts';
import type { FlowTask, TaskAssignees, TaskEscalation } from './task-types.ts';
import type { ConnectorContext, ConnectorResult } from './types.ts';

/** The input of a Task node. */
interface TaskInput {
  readonly title?: LocalText;
  readonly form?: JsonSchemaObject;
  /** What each button asks for, by its port name. */
  readonly buttons?: Readonly<
    Record<string, { readonly required?: readonly string[]; readonly isConfirmed?: boolean }>
  >;
  readonly assignees: TaskAssignees;
  readonly quorum?: number;
  readonly decisive?: readonly string[];
  readonly dueMs?: number;
  readonly requester?: string;
  /** How often its people are reminded until the deadline. */
  readonly remindMs?: number;
  /** Who is added after how long. */
  readonly escalations?: readonly TaskEscalation[];
  /** The calendar its times count by, instead of the default one. */
  readonly calendar?: TaskCalendarRef;
}

/** The ports every task has besides its buttons. */
const FIXED = ['default', 'error', 'timeout', 'cancelled'];

/**
 * The built-in human task node: its buttons are the node's own ports (at least two), and it has
 * the fixed ports `timeout`, `cancelled` and `error`. Its step opens a task and waits for it.
 */
class TaskNode {
  attach(): void {
    flowConnectors.attach({
      fqn: FQN.of('Task'),
      version: 1,
      kind: 'logic',
      sideEffects: true,
      dynamicPorts: true,
      isEveryPortConnected: true,
      ports: [
        { name: 'timeout', kind: 'warning' },
        { name: 'cancelled', kind: 'neutral' },
      ],
      check: (inputs, node) => this._check(inputs, node),
      look: { icon: 'person', label: { en: 'Human task' } },
      input: { type: 'object', required: ['assignees'] },
      execute: (ctx: ConnectorContext<TaskInput>) => this._run(ctx),
    });
  }

  private async _run(ctx: ConnectorContext<TaskInput>): Promise<ConnectorResult<unknown>> {
    const { input, node } = ctx;
    if (node?.run === undefined) {
      throw new DeveloperError(
        'leyyo.flow.engine.task-outside-run',
        'A task runs only in a run',
        {},
      );
    }
    const now = new Date();
    const { calendar, pin } = await taskCalendars.open(input.calendar);
    let dueAt =
      input.dueMs === undefined ? undefined : calendar.add(now, input.dueMs).toISOString();
    const task: FlowTask = {
      id: ctx.stepKey,
      run: node.run.id,
      node: node.id,
      flow: node.run.flow,
      status: 'open',
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.form === undefined ? {} : { form: input.form }),
      buttons: (node.ownPorts ?? []).map((p) => ({ ...p, ...input.buttons?.[p.name] })),
      assignees: input.assignees,
      quorum: input.quorum ?? 1,
      decisive: input.decisive ?? [],
      ...(input.requester === undefined ? {} : { requester: input.requester }),
      answers: [],
      createdAt: now.toISOString(),
      ...(dueAt === undefined ? {} : { dueAt }),
      ...this._timersOf(input, now, calendar),
      ...(pin === undefined ? {} : { calendar: pin }),
      revision: 1,
    };
    const opened = taskLog.add(task, 'opened');
    if (await taskBook.open(opened)) {
      await taskLog.written(undefined, opened);
      await taskTimers.plan(task);
    } else {
      // A step tried again: the deadline is the one the open task keeps, not one counted anew.
      dueAt = (await taskBook.store.find(task.id))?.dueAt ?? dueAt;
    }
    return {
      wait: {
        signal: { name: TASK_SIGNAL, key: ctx.stepKey },
        // The deadline in working time, waited for in wall-clock time.
        ...(dueAt === undefined
          ? {}
          : { delayMs: Math.max(0, Date.parse(dueAt) - now.getTime()), onTime: 'timeout' }),
      },
    };
  }

  /** The reminders and escalations of a task opened at `now`. */
  private _timersOf(input: TaskInput, now: Date, calendar: TaskCalendar): Partial<FlowTask> {
    const { remindMs, escalations } = input;
    return {
      ...(remindMs === undefined
        ? {}
        : {
            remindMs,
            nextRemindAt: calendar.add(now, remindMs).toISOString(),
            reminded: 0,
          }),
      ...(escalations === undefined || escalations.length === 0
        ? {}
        : {
            // In the order of their time, so `escalated` counts the ones that came.
            escalations: [...escalations]
              .sort((a, b) => a.afterMs - b.afterMs)
              .map((e) => ({ ...e, at: calendar.add(now, e.afterMs).toISOString() })),
            escalated: 0,
          }),
    };
  }

  /** A sound `remindMs` and `escalations`, or the problem. */
  private _checkTimers(inputs: Readonly<Record<string, unknown>>): string | undefined {
    const { remindMs } = inputs;
    if (remindMs !== undefined && !(Number.isSafeInteger(remindMs) && (remindMs as number) > 0)) {
      return 'has a remindMs that is not a whole number of milliseconds from 1';
    }
    const escalations = inputs['escalations'];
    if (
      escalations !== undefined &&
      (!Array.isArray(escalations) ||
        escalations.some(
          (e: { afterMs?: unknown; assignees?: unknown }) =>
            !Number.isSafeInteger(e.afterMs) || typeof e.assignees !== 'object',
        ))
    ) {
      return 'has escalations that are not a list of { afterMs, assignees }';
    }
    return undefined;
  }

  /** A `calendar` that names one, or the problem; an expression is looked at in the run. */
  private _checkCalendar(inputs: Readonly<Record<string, unknown>>): string | undefined {
    const { calendar } = inputs;
    if (calendar === undefined || typeof calendar === 'string') {
      return undefined;
    }
    const { name, revision } = (calendar ?? {}) as { name?: unknown; revision?: unknown };
    const isNamed = typeof name === 'string' && name !== '';
    return isNamed && (revision === undefined || typeof revision === 'string')
      ? undefined
      : 'has a calendar that is not { name, revision? }, both texts';
  }

  /** At least two buttons, none named like a fixed port, someone to answer, a sound quorum. */
  private _check(inputs: Readonly<Record<string, unknown>>, node: NodeJson): string | undefined {
    const buttons = (node.ports ?? []).map((p) => p.name);
    if (buttons.length < 2) {
      return 'has fewer than two buttons; a task with one is a notification, a connector';
    }
    const fixed = buttons.find((b) => FIXED.includes(b));
    if (fixed !== undefined) {
      return `has a button named ${fixed}, a fixed port of every task`;
    }
    const assignees = inputs['assignees'] as Record<string, unknown> | undefined;
    const hasAssignees = ['users', 'roles', 'groups'].some((k) => assignees?.[k] !== undefined);
    if (!hasAssignees) {
      return 'has no assignees (users, roles or groups)';
    }
    const timers = this._checkTimers(inputs) ?? this._checkCalendar(inputs);
    if (timers !== undefined) {
      return timers;
    }
    const { quorum } = inputs;
    if (
      quorum !== undefined &&
      !(typeof quorum === 'string' || (Number.isInteger(quorum) && (quorum as number) > 0))
    ) {
      return 'has a quorum that is not a whole number from 1';
    }
    const named = [
      ...((inputs['decisive'] as string[] | undefined) ?? []),
      ...Object.keys((inputs['buttons'] as object | undefined) ?? {}),
    ];
    const unknown = named.find((b) => !buttons.includes(b));
    return unknown === undefined
      ? undefined
      : `names the button ${unknown}, which it does not have`;
  }
}

new TaskNode().attach();
