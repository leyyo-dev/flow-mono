import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DeveloperError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  flowConnectors,
  flowEngine,
  flowTasks,
  TaskCalendarUnavailableError,
  workdayCalendar,
  type FlowTask,
  type TaskCalendar,
  type TaskCalendarRef,
} from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

// The branches of Velo approve repairs in their own working hours, which change from time to time.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Wednesday, 2026-07-01, 10:00 UTC. */
const NOW = new Date('2026-07-01T10:00:00.000Z');
const mert = { user: 'mert' };

const tenantOf = new AsyncLocalStorage<Readonly<Record<string, string>>>();
/** `add` that puts the time a fixed number of hours later, so a test sees which one counted. */
const shifted = (hours: number): TaskCalendar => ({
  add: (from, ms) => new Date(from.getTime() + ms + hours * HOUR),
});
/** The calendars by `tenant/name/revision`, and the current revision by `tenant/name`. */
const table = new Map<string, TaskCalendar>();
const current = new Map<string, string>();
const asked: string[] = [];
/** Every blueprint is a version of its own: a kept version never changes. */
let version = 0;

const repair = (inputs: Record<string, unknown> = {}): BlueprintJson => ({
  fqn: 'velo.repairs.Repair',
  version: ++version,
  nodes: [
    {
      id: 'ask',
      connector: 'leyyo.flow.engine.Task@1',
      ports: [
        { name: 'approve', kind: 'positive' },
        { name: 'reject', kind: 'negative' },
      ],
      inputs: { assignees: { users: ['mert'] }, calendar: { name: 'office' }, ...inputs },
    },
  ],
  edges: [],
});

async function opened(inputs: Record<string, unknown> = {}): Promise<FlowTask> {
  const run = await flowEngine.start(repair(inputs));
  const task = await flowTasks.find(`${run.id}:ask:1`);
  assert.ok(task, JSON.stringify(run.error));
  return task;
}

const attach = (): void => {
  flowTasks.useDelayer({ schedule: () => Promise.resolve() });
  flowTasks.useCalendars({
    find: async ({ name, revision }: TaskCalendarRef) => {
      const key = `${tenantOf.getStore()?.['tenant'] ?? ''}/${name}`;
      // Another call comes in between, as with a table in a database.
      await Promise.resolve();
      const found = revision ?? current.get(key);
      asked.push(`${key}/${found ?? ''}`);
      const calendar = table.get(`${key}/${found ?? ''}`);
      return calendar === undefined || found === undefined
        ? undefined
        : { calendar, revision: found };
    },
  });
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  flowEngine.use({
    isolation: {
      capture: () => tenantOf.getStore(),
      runIn: (values, work) => tenantOf.run(values, work),
    },
  });
  attach();
  table.set('/office/1', shifted(1)).set('/office/2', shifted(2));
  current.set('/office', '1');
});

afterEach(() => {
  vi.useRealTimers();
  flowConnectors.$testReset();
  flowEngine.$testReset();
  table.clear();
  current.clear();
  asked.length = 0;
});

describe('calendars of tasks', () => {
  test('[flow-t415] a task keeps the revision it opened with; a new one counts only for the tasks opened after it', async () => {
    const times = {
      dueMs: 9 * DAY,
      remindMs: DAY,
      escalations: [{ afterMs: 2 * DAY, assignees: { users: ['boss'] } }],
    };
    const old = await opened(times);
    testMatch.like(old, {
      calendar: { name: 'office', revision: '1' },
      dueAt: '2026-07-10T11:00:00.000Z',
      nextRemindAt: '2026-07-02T11:00:00.000Z',
      escalations: [{ at: '2026-07-03T11:00:00.000Z' }],
    });
    current.set('/office', '2');
    const next = await opened(times);
    testMatch.like(next, {
      calendar: { name: 'office', revision: '2' },
      dueAt: '2026-07-10T12:00:00.000Z',
    });
    await flowTasks.wake(`task:${old.id}:remind`, old.nextRemindAt ?? '');
    assert.equal((await flowTasks.find(old.id))?.nextRemindAt, '2026-07-03T12:00:00.000Z');
    const snoozed = await flowTasks.snooze(old.id, mert, HOUR);
    assert.equal(snoozed.nextRemindAt, '2026-07-01T12:00:00.000Z');
    // Asked for by its revision, a task takes one that is not the current one.
    const asks = await opened({ calendar: { name: 'office', revision: '1' }, dueMs: DAY });
    assert.equal(asks.dueAt, '2026-07-02T11:00:00.000Z');
  });

  test('[flow-t416] tenants that open tasks at once get their own calendar, also when a timer without a tenant wakes them', async () => {
    for (const [tenant, hours] of [
      ['north', 3],
      ['south', 5],
    ] as const) {
      table.set(`${tenant}/office/1`, shifted(hours));
      current.set(`${tenant}/office`, '1');
    }
    const tenants = ['north', 'south', 'north', 'south'];
    const tasks = await Promise.all(
      tenants.map((tenant) => tenantOf.run({ tenant }, () => opened({ remindMs: DAY }))),
    );
    testMatch.same(
      tasks.map((t) => [t.calendar?.isolation?.['tenant'], t.nextRemindAt]),
      [
        ['north', '2026-07-02T13:00:00.000Z'],
        ['south', '2026-07-02T15:00:00.000Z'],
        ['north', '2026-07-02T13:00:00.000Z'],
        ['south', '2026-07-02T15:00:00.000Z'],
      ],
    );
    asked.length = 0;
    await Promise.all(
      tasks.map((t) => flowTasks.wake(`task:${t.id}:remind`, t.nextRemindAt ?? '')),
    );
    testMatch.same([...new Set(asked)].sort(), ['north/office/1', 'south/office/1']);
    const after = await Promise.all(tasks.map((t) => flowTasks.find(t.id)));
    testMatch.same(
      after.map((t) => t?.nextRemindAt),
      [
        '2026-07-03T16:00:00.000Z',
        '2026-07-03T20:00:00.000Z',
        '2026-07-03T16:00:00.000Z',
        '2026-07-03T20:00:00.000Z',
      ],
    );
  });

  test('[flow-t417] a revision that is missing opens no task, refuses a snooze and holds a reminder back until it is there again', async () => {
    const run = await flowEngine.start(repair({ calendar: { name: 'office', revision: '9' } }));
    assert.equal(run.status, 'failed');
    assert.equal(await flowTasks.find(`${run.id}:ask:1`), undefined);
    const reminded = vi.fn();
    flowTasks.onRemind(reminded);
    const task = await opened({
      remindMs: DAY,
      escalations: [{ afterMs: DAY, assignees: { users: ['boss'] } }],
    });
    table.delete('/office/1');
    const refused = await testTool.rejectionOf(flowTasks.snooze(task.id, mert, HOUR));
    assert.ok(refused instanceof TaskCalendarUnavailableError);
    testMatch.same(refused.params, { name: 'office', revision: '1' });
    const wake = flowTasks.wake(`task:${task.id}:remind`, task.nextRemindAt ?? '');
    assert.ok((await testTool.rejectionOf(wake)) instanceof TaskCalendarUnavailableError);
    // The recovery goes on without it: the escalation, whose moment is kept, comes.
    await flowEngine.recover(new Date(NOW.getTime() + 2 * DAY));
    assert.equal(reminded.mock.calls.length, 0);
    assert.equal((await flowTasks.find(task.id))?.escalated, 1);
    table.set('/office/1', shifted(1));
    await flowEngine.recover(new Date(NOW.getTime() + 4 * DAY));
    assert.equal(reminded.mock.calls.length, 1);
    // A source that answers another revision than the one asked has none.
    flowTasks.useCalendars({ find: () => ({ revision: '2', calendar: shifted(2) }) });
    const other = await testTool.rejectionOf(flowTasks.snooze(task.id, mert, HOUR));
    assert.ok(other instanceof TaskCalendarUnavailableError);
  });

  test('[flow-t418] a task that names none counts by useCalendar; one that names a calendar without any attached says so', async () => {
    flowTasks.useCalendar(shifted(7));
    const plain = await opened({ calendar: undefined, dueMs: DAY });
    assert.deepEqual([plain.calendar, plain.dueAt], [undefined, '2026-07-02T17:00:00.000Z']);
    const task = await opened({ remindMs: DAY });
    // What a new process has: the tasks of the store, and what the application attaches at start.
    flowTasks.$testReset();
    const missing = await testTool.rejectionOf(flowTasks.snooze(task.id, mert, HOUR));
    assert.ok(missing instanceof DeveloperError);
    assert.equal(missing.code, 'leyyo.flow.engine.no-task-calendars');
    attach();
    current.set('/office', '2');
    await flowEngine.recover(new Date(NOW.getTime() + 2 * DAY));
    const after = await flowTasks.find(task.id);
    assert.deepEqual([after?.reminded, after?.nextRemindAt], [1, '2026-07-04T11:00:00.000Z']);
    const wrong = await testTool.rejectionOf(
      flowEngine.checkPublishing(repair({ calendar: { revision: '1' } })),
    );
    assert.match((wrong as DeveloperError).message, /calendar/);
  });

  test('[flow-t419] half days and daylight saving are the calendar of the application', async () => {
    // Berlin, 09:00 to 17:00, on Saturdays to 13:00: each day a workday calendar of its own offset.
    const berlin: TaskCalendar = {
      add: (from, ms) => {
        let at = from;
        let left = ms;
        for (;;) {
          const name = new Intl.DateTimeFormat('en-US', {
            timeZone: 'Europe/Berlin',
            timeZoneName: 'longOffset',
          })
            .formatToParts(new Date(at.getTime() + 12 * HOUR))
            .find((p) => p.type === 'timeZoneName')?.value;
          const offset = Number(name?.slice(4, 6)) * 60;
          const day = new Date(at.getTime() + offset * 60_000);
          const midnight = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
          const open = midnight + (9 - offset / 60) * HOUR;
          const hours = [0, 8, 8, 8, 8, 8, 4][day.getUTCDay()] ?? 0;
          const start = Math.max(at.getTime(), open);
          const free = Math.max(0, open + hours * HOUR - start);
          if (left <= free) {
            return new Date(start + left);
          }
          left -= free;
          at = new Date(midnight + DAY - offset * 60_000);
        }
      },
    };
    table.set('/berlin/2026', berlin);
    const from = async (now: string, hours: number): Promise<string | undefined> => {
      vi.setSystemTime(new Date(now));
      const calendar = { name: 'berlin', revision: '2026' };
      return (await opened({ calendar, dueMs: hours * HOUR })).dueAt;
    };
    // Friday 16:00 in summer time: 1 hour today, 4 on the half Saturday, 1 on Monday, by then in
    // winter time (the clocks went back on Sunday, 2026-10-25).
    assert.equal(await from('2026-10-23T14:00:00.000Z', 5), '2026-10-24T11:00:00.000Z');
    assert.equal(await from('2026-10-23T14:00:00.000Z', 6), '2026-10-26T09:00:00.000Z');
    // The other way in spring (2026-03-29): Monday 10:00 is one hour earlier in UTC.
    assert.equal(await from('2026-03-27T15:00:00.000Z', 6), '2026-03-30T08:00:00.000Z');
    // The calendar of leyyo keeps its one offset: an hour off after the change.
    const fixed = workdayCalendar({ endHour: 17, utcOffsetMinutes: 120 });
    assert.equal(
      fixed.add(new Date('2026-10-23T14:00:00.000Z'), 2 * HOUR).toISOString(),
      '2026-10-26T08:00:00.000Z',
    );
  });
});
