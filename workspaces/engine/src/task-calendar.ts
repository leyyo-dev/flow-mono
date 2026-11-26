/**
 * When working time passes: deadlines, reminders and escalations of tasks count it instead of
 * wall-clock time when the application attaches one (`flowTasks.useCalendar`).
 */
export interface TaskCalendar {
  /** The moment `ms` of working time after `from`. */
  add(from: Date, ms: number): Date;
}

/** The working days and hours of `workdayCalendar`. */
export interface WorkdayOptions {
  /** The working days, 0 for Sunday to 6 for Saturday; Monday to Friday by default. */
  readonly days?: readonly number[];
  /** The first working hour of a day, 9 by default. */
  readonly startHour?: number;
  /** The hour the working day ends, 18 by default. */
  readonly endHour?: number;
  /** The offset of the local time from UTC, in minutes (180 for Istanbul); 0 by default. */
  readonly utcOffsetMinutes?: number;
  /** Days off, as `YYYY-MM-DD` in local time. */
  readonly holidays?: readonly string[];
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEKDAYS = [1, 2, 3, 4, 5];

/** The time that always passes: wall-clock time. */
class ClockCalendar implements TaskCalendar {
  add(from: Date, ms: number): Date {
    return new Date(from.getTime() + ms);
  }
}

/** Working days and hours at a fixed offset from UTC, with days off. */
class WorkdayCalendar implements TaskCalendar {
  private readonly _days: ReadonlySet<number>;
  private readonly _start: number;
  private readonly _end: number;
  private readonly _offset: number;
  private readonly _holidays: ReadonlySet<string>;

  constructor(options: WorkdayOptions) {
    this._days = new Set(options.days ?? WEEKDAYS);
    this._start = (options.startHour ?? 9) * HOUR;
    this._end = (options.endHour ?? 18) * HOUR;
    this._offset = (options.utcOffsetMinutes ?? 0) * 60_000;
    this._holidays = new Set(options.holidays ?? []);
  }

  add(from: Date, ms: number): Date {
    let left = Math.max(0, ms);
    // Local time as a UTC timestamp: the day and the hour read with the UTC getters.
    let local = from.getTime() + this._offset;
    for (let guard = 0; guard < 3660; guard++) {
      const dayStart = Math.floor(local / DAY) * DAY;
      const start = dayStart + this._start;
      const end = dayStart + this._end;
      if (!this._isWorkday(dayStart) || local >= end) {
        local = dayStart + DAY + this._start;
        continue;
      }
      local = Math.max(local, start);
      if (left <= end - local) {
        return new Date(local + left - this._offset);
      }
      left -= end - local;
      local = dayStart + DAY + this._start;
    }
    return new Date(local + left - this._offset);
  }

  private _isWorkday(dayStart: number): boolean {
    const day = new Date(dayStart);
    return this._days.has(day.getUTCDay()) && !this._holidays.has(day.toISOString().slice(0, 10));
  }
}

/**
 * The time that always passes, as tasks count it without a calendar.
 * @internal
 */
export const clockCalendar: TaskCalendar = new ClockCalendar();

/**
 * A calendar of working days and hours: `workdayCalendar({ startHour: 9, endHour: 18,
 * utcOffsetMinutes: 180, holidays: ['2026-10-29'] })`. A new calendar per call: each holds its own
 * days and hours.
 */
export function workdayCalendar(options: WorkdayOptions = {}): TaskCalendar {
  return new WorkdayCalendar(options);
}
