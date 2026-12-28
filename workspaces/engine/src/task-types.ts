import type { FlowDelayer } from '@leyyo/flow';
import type { JsonSchemaObject, LocalText } from '@leyyo/flow-types';
import type { TaskCalendar, TaskCalendarPin, TaskCalendars } from './task-calendar.ts';
import type { TaskLogKind } from './task-log-kind.ts';
import type { TaskStatus } from './task-status.ts';

/** A button of a task: a port of its node, and what pressing it asks for. */
export interface TaskButton {
  /** The port it leads to. */
  readonly name: string;
  readonly kind: string;
  readonly label?: LocalText;
  /** Fields of the data this button needs (a reason to reject). */
  readonly required?: readonly string[];
  /** Whether the inbox asks "are you sure" before pressing it; leyyo only carries it. */
  readonly isConfirmed?: boolean;
}

/** Who may answer a task: users, roles, groups; one match is enough. */
export interface TaskAssignees {
  readonly users?: readonly string[];
  readonly roles?: readonly string[];
  readonly groups?: readonly string[];
}

/** The person acting on a task, as the application knows them. */
export interface TaskActor {
  readonly user: string;
  readonly roles?: readonly string[];
  readonly groups?: readonly string[];
}

/** One person's answer. */
export interface TaskAnswer {
  readonly user: string;
  readonly button: string;
  readonly data: Readonly<Record<string, unknown>>;
  /** When (ISO 8601, UTC). */
  readonly at: string;
}

/** A human task: what a node of a run asks of people, and their answers. */
export interface FlowTask {
  /** The step key of its node's visit. */
  readonly id: string;
  readonly run: string;
  readonly node: string;
  /** The flow, `fqn@version`. */
  readonly flow: string;
  readonly status: TaskStatus;
  readonly title?: LocalText;
  /** The JSON Schema of the form; the answers' data is checked against it. */
  readonly form?: JsonSchemaObject;
  readonly buttons: readonly TaskButton[];
  readonly assignees: TaskAssignees;
  /** How many people must press the same button; 1 by default. */
  readonly quorum: number;
  /** Buttons that decide at once, whoever presses them (one refusal is enough). */
  readonly decisive: readonly string[];
  /** Who asked for it; never answers it (four eyes). */
  readonly requester?: string;
  /** Who works on it now; the others wait. */
  readonly claimedBy?: string;
  /** Who handed it to another one (`delegate`); they no longer answer it, by role or group either. */
  readonly handedOff?: readonly string[];
  readonly answers: readonly TaskAnswer[];
  /** The port it ended by: a button, `timeout` or `cancelled`. */
  readonly result?: string;
  readonly createdAt: string;
  readonly dueAt?: string;
  readonly closedAt?: string;
  /** How often its people are reminded, until the deadline. */
  readonly remindMs?: number;
  /** When the next reminder comes (`snooze` moves it). */
  readonly nextRemindAt?: string;
  /** How many reminders went out. */
  readonly reminded?: number;
  /** Who is added after how long, in order. */
  readonly escalations?: readonly TaskEscalationStep[];
  /** How many escalations happened. */
  readonly escalated?: number;
  /** Which escalations happened, by their index: one whose wake came late still comes. */
  readonly escalatedSteps?: readonly number[];
  /** The calendar its node named, in the revision it opened with; missing for the default one. */
  readonly calendar?: TaskCalendarPin;
  /** Who did what to it, oldest first. */
  readonly log?: readonly TaskLogEntry[];
  /** Moves on with every write; a write of another revision fails. */
  readonly revision: number;
}

/** An escalation of a task: after `afterMs` from its opening, `assignees` may answer too. */
export interface TaskEscalation {
  readonly afterMs: number;
  readonly assignees: TaskAssignees;
}

/** An escalation of an open task, with its moment: counted once, when the task opened. */
export interface TaskEscalationStep extends TaskEscalation {
  /** When it comes (ISO 8601, UTC). */
  readonly at: string;
}

/** An entry of a task's log: when, what, who, and what else it says (the user delegated to). */
export interface TaskLogEntry {
  /** When (ISO 8601, UTC). */
  readonly at: string;
  readonly kind: TaskLogKind;
  readonly user?: string;
  readonly detail?: string;
}

/** A page of tasks. */
export interface TaskPage {
  readonly items: readonly FlowTask[];
  readonly pagination: { readonly limit: number; readonly offset: number; readonly total: number };
}

/**
 * Where tasks are kept; the application attaches it (`flowTasks.use`). Its open tasks by assignee
 * are the inbox.
 */
export interface TaskStore {
  insert(task: FlowTask): Promise<void>;
  /**
   * The task of the id; `undefined` for one of another isolation (tenant) than the call's. A call
   * without isolation values finds any task, but with `isActor` (someone answers, claims or hands
   * off a task) only one that was opened without them.
   */
  find(id: string, options?: { readonly isActor?: boolean }): Promise<FlowTask | undefined>;
  /**
   * Replaces the task when the stored one has `task.revision`; the stored copy gets the next one.
   * @throws {TaskChangedError} when another write came first.
   */
  update(task: FlowTask): Promise<FlowTask>;
  /**
   * The open tasks the actor may answer, oldest first: an assignee by user, role or group, but
   * not the requester, one who handed it off, or while another one holds it
   * (`flowTasks.mayAnswer`). Only tasks of the call's isolation; without isolation values only
   * those opened without them.
   */
  findOpen(
    actor: TaskActor,
    page: { readonly limit: number; readonly offset: number },
  ): Promise<TaskPage>;
}

/**
 * Works on human tasks: the inbox, claims and answers, on the task store `main` of
 * `flowTaskStores` (`FlowTaskEntity.create().configure({ store: 'main' }).attach()` of
 * `@leyyo/flow-entity`).
 */
export interface FlowTasks {
  /**
   * A task, or `undefined`; a call with a tenant finds only its own. A call without one is the
   * system and finds any: check the user before answering what it gives.
   */
  find(id: string): Promise<FlowTask | undefined>;
  /**
   * Whether the actor may answer the task now: an assignee, not the requester, not one who
   * handed it off, and nobody else holds it. What a task store's inbox filters by.
   */
  mayAnswer(task: FlowTask, actor: TaskActor): boolean;
  /**
   * The open tasks the actor may answer, oldest first; `limit` 1–100 (20), `offset` from 0. An
   * actor sees and answers the tasks of the call's tenant; in a call without a tenant only those
   * opened without one (the same for `complete`, `claim`, `release`, `delegate` and `snooze`).
   */
  inbox(
    actor: TaskActor,
    page?: { readonly limit?: number; readonly offset?: number },
  ): Promise<TaskPage>;
  /**
   * Answers a task with a button and the form's data. When the button reaches the quorum (or is
   * decisive) the task is done and its run goes on by the button's port with
   * `{ user, at, button, data, answers }`.
   * @throws {TaskNotFoundError}; {TaskClosedError}; {TaskNotAssignedError}; {TaskRequesterError};
   * {TaskAnsweredError}; {ValidationError} for an unknown button or data that misses the form or
   * the button's fields.
   */
  complete(
    id: string,
    actor: TaskActor,
    button: string,
    data?: Readonly<Record<string, unknown>>,
  ): Promise<FlowTask>;
  /**
   * Claims an open task, so the other assignees wait; claiming it again is fine.
   * @throws {TaskNotFoundError}; {TaskClosedError}; {TaskNotAssignedError} for an actor who is not
   * an assignee, or when another one holds it.
   */
  claim(id: string, actor: TaskActor): Promise<FlowTask>;
  /**
   * Lets a claimed task go.
   * @throws {TaskNotFoundError}; {TaskClosedError}; {TaskNotAssignedError}.
   */
  release(id: string, actor: TaskActor): Promise<FlowTask>;
  /**
   * Hands the actor's part of a task to another user.
   * @throws {TaskNotFoundError}; {TaskClosedError}; {TaskNotAssignedError}.
   */
  delegate(id: string, actor: TaskActor, to: string): Promise<FlowTask>;
  /**
   * Cancels an open task; its run goes on by the `cancelled` port.
   * @throws {TaskNotFoundError}; {TaskClosedError}.
   */
  cancel(id: string): Promise<FlowTask>;
  /**
   * The delayer of the reminders and escalations; timers of this process by default,
   * `delayedDelayer('leyyo.flow.tasks', (target, at) => flowTasks.wake(target, at))` of
   * `@leyyo/flow-entity` in production.
   */
  useDelayer(delayer: FlowDelayer): void;
  /** A timer of a task came (`target`, `at`): what the delayer calls. */
  wake(target: string, at: string): Promise<void>;
  /** Called with a task when its people are reminded (the application mails them). */
  onRemind(callback: (task: FlowTask) => void | Promise<void>): void;
  /**
   * Counts the deadlines, reminders, escalations and snoozes of the tasks opened from now on in
   * working time (`workdayCalendar(...)`); wall-clock time by default. A task whose node names a
   * `calendar` counts by that one instead (`useCalendars`).
   */
  useCalendar(calendar: TaskCalendar): void;
  /**
   * The calendars a task may name (`calendar: { name, revision? }` of its node), by name and
   * revision. A task keeps the revision it opened with, in the isolation of its run.
   */
  useCalendars(calendars: TaskCalendars): void;
  /** Called with a task and an entry of its log once the change is written: for a history. */
  onLogged(callback: (task: FlowTask, entry: TaskLogEntry) => void | Promise<void>): void;
  /** Called with a task when an escalation added its assignees. */
  onEscalate(callback: (task: FlowTask) => void | Promise<void>): void;
  /**
   * "Remind me later": moves the next reminder of an open task by `delayMs` from now; a task
   * without `remindMs` reminds once then.
   * @throws {ValidationError} for a `delayMs` that is not a whole number from 1;
   * {TaskNotFoundError}; {TaskClosedError}; {TaskNotAssignedError}; {TaskRequesterError};
   * {TaskCalendarUnavailableError} when the calendar the task keeps is gone.
   */
  snooze(id: string, actor: TaskActor, delayMs: number): Promise<FlowTask>;
  /** Forgets the store; only for tests. */
  $testReset(): void;
}
