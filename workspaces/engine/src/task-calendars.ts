import { DeveloperError } from '@leyyo/core';
import { TaskCalendarUnavailableError } from './errors/task-calendar-unavailable.error.ts';
import { runIsolation } from './run-isolation.ts';
import {
  clockCalendar,
  type TaskCalendar,
  type TaskCalendarFound,
  type TaskCalendarPin,
  type TaskCalendarRef,
  type TaskCalendars,
} from './task-calendar.ts';

/** The calendar a task opens with, and what it keeps of it. */
interface OpenedCalendar {
  readonly calendar: TaskCalendar;
  /** Missing for the default calendar: a task without a `calendar` input keeps none. */
  readonly pin?: TaskCalendarPin;
}

/**
 * The calendars of the tasks: the default of every task, and those a task names itself.
 * @internal
 */
class OwnCalendars {
  /** How working time passes for a task that names no calendar; wall-clock time by default. */
  fallback: TaskCalendar = clockCalendar;
  private _source: TaskCalendars | undefined;

  use(source: TaskCalendars): void {
    this._source = source;
  }

  /** The calendar of a task that opens now, in the isolation of the active step. */
  async open(ref: TaskCalendarRef | undefined): Promise<OpenedCalendar> {
    if (ref === undefined) {
      return { calendar: this.fallback };
    }
    const { calendar, revision } = await this._find(ref);
    const isolation = runIsolation.capture();
    return {
      calendar,
      pin: { name: ref.name, revision, ...(isolation === undefined ? {} : { isolation }) },
    };
  }

  /** The calendar an open task keeps, asked in its own isolation, whoever calls. */
  async of(task: { readonly calendar?: TaskCalendarPin }): Promise<TaskCalendar> {
    const { calendar: pin } = task;
    if (pin === undefined) {
      return this.fallback;
    }
    const { name, revision, isolation } = pin;
    const { calendar } = await runIsolation.run(isolation === undefined ? {} : { isolation }, () =>
      this._find({ name, revision }),
    );
    return calendar;
  }

  $testReset(): void {
    this.fallback = clockCalendar;
    this._source = undefined;
  }

  private async _find(ref: TaskCalendarRef): Promise<TaskCalendarFound> {
    if (this._source === undefined) {
      throw new DeveloperError(
        'leyyo.flow.engine.no-task-calendars',
        'A task names a calendar, but no calendars are attached',
        {
          calendar: ref.name,
          fix: 'Call flowTasks.useCalendars({ find: (ref) => ... }) at start, or remove the calendar input of the task.',
        },
      );
    }
    const found = await this._source.find(ref);
    // Another revision than the one asked is none: the time of the task would move silently.
    if (found === undefined || (ref.revision !== undefined && found.revision !== ref.revision)) {
      throw new TaskCalendarUnavailableError({
        name: ref.name,
        revision: ref.revision ?? 'current',
      });
    }
    return found;
  }
}

/**
 * The calendars of the tasks.
 * @internal
 */
export const taskCalendars = new OwnCalendars();
