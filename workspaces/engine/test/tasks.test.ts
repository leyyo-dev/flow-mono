import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, ValidationError, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  flowConnectors,
  flowEngine,
  flowTasks,
  workdayCalendar,
  TaskAnsweredError,
  TaskClosedError,
  TaskNotAssignedError,
  TaskRequesterError,
  type FlowRun,
  type TaskLogEntry,
} from '@leyyo/flow-engine';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';

// An expense claim of the shop waits for the employee's manager or the finance team.
const FQN = defineNamespace('velo.office');
const DAY = 86_400_000;
const visited: string[] = [];

const note = (id: string): NodeJson => ({
  id,
  connector: 'velo.office.Note@1',
  inputs: { text: id },
});
const edge = (source: string, sourcePort: string, target: string): EdgeJson => ({
  id: `${source}-${sourcePort}-${target}`,
  source,
  sourcePort,
  target,
});

/** The approval: two buttons, a reason to reject, the manager or finance, a deadline. */
const approval = (inputs: Record<string, unknown> = {}): BlueprintJson => ({
  fqn: 'velo.office.Expense',
  version: 1,
  nodes: [
    note('asked'),
    {
      id: 'approve',
      connector: 'leyyo.flow.engine.Task@1',
      ports: [
        { name: 'approve', kind: 'positive' },
        { name: 'reject', kind: 'negative' },
      ],
      inputs: {
        title: { en: 'Expense of {{$input.employee}}' },
        form: { type: 'object', properties: { comment: { type: 'string' } } },
        buttons: { reject: { required: ['reason'], isConfirmed: true } },
        assignees: { users: ['{{$input.manager}}'], roles: ['finance'] },
        requester: '{{$input.employee}}',
        dueMs: 3 * DAY,
        ...inputs,
      },
    },
    note('paid'),
    note('refused'),
    note('escalated'),
    note('dropped'),
  ],
  edges: [
    edge('asked', 'default', 'approve'),
    edge('approve', 'approve', 'paid'),
    edge('approve', 'reject', 'refused'),
    edge('approve', 'timeout', 'escalated'),
    edge('approve', 'cancelled', 'dropped'),
  ],
});
const claim = { employee: 'eda', manager: 'mert' };
const taskOf = (run: FlowRun): string => `${run.id}:approve:1`;
const statusOf = async (run: FlowRun): Promise<string | undefined> =>
  (await flowEngine.find(run.id))?.status;

beforeEach(() => {
  flowConnectors.attach({
    fqn: FQN.of('Note'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: ({ input }) => {
      visited.push((input as { text: string }).text);
      return {};
    },
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
});

describe('human tasks', () => {
  test('[flow-t148] a task opens with its buttons, shows in the inboxes and its button leads the run', async () => {
    const run = await flowEngine.start(approval(), { input: claim });
    const task = await flowTasks.find(taskOf(run));
    assert.deepEqual(
      [run.status, task?.status, task?.title, task?.buttons.map((b) => [b.name, b.kind])],
      [
        'waiting',
        'open',
        { en: 'Expense of eda' },
        [
          ['approve', 'positive'],
          ['reject', 'negative'],
        ],
      ],
    );
    const inboxes = await Promise.all([
      flowTasks.inbox({ user: 'mert' }),
      flowTasks.inbox({ user: 'filiz', roles: ['finance'] }),
      flowTasks.inbox({ user: 'okan' }),
    ]);
    assert.deepEqual(
      inboxes.map((i) => i.pagination.total),
      [1, 1, 0],
    );
    await flowTasks.complete(taskOf(run), { user: 'mert' }, 'approve', { comment: 'fine' });
    const done = await flowEngine.find(run.id);
    assert.deepEqual(
      [done?.status, visited, (done?.outputs['approve'] as { user: string }).user],
      ['completed', ['asked', 'paid'], 'mert'],
    );
  });

  test('[flow-t149] a button asks for its fields and the form checks the data; a closed task refuses', async () => {
    const run = await flowEngine.start(approval(), { input: claim });
    const missing = await testTool.rejectionOf(
      flowTasks.complete(taskOf(run), { user: 'mert' }, 'reject'),
    );
    assert.ok(missing instanceof ValidationError);
    const unknown = await testTool.rejectionOf(
      flowTasks.complete(taskOf(run), { user: 'mert' }, 'maybe'),
    );
    assert.ok(unknown instanceof ValidationError);
    await flowTasks.complete(taskOf(run), { user: 'mert' }, 'reject', { reason: 'no receipt' });
    assert.deepEqual(visited, ['asked', 'refused']);
    const again = await testTool.rejectionOf(
      flowTasks.complete(taskOf(run), { user: 'filiz', roles: ['finance'] }, 'approve'),
    );
    assert.ok(again instanceof TaskClosedError);
  });

  test('[flow-t150] four eyes, assignees and claims: who may answer a task', async () => {
    const run = await flowEngine.start(approval(), { input: claim });
    const id = taskOf(run);
    const own = await testTool.rejectionOf(
      flowTasks.complete(id, { user: 'eda', roles: ['finance'] }, 'approve'),
    );
    assert.ok(own instanceof TaskRequesterError);
    assert.ok(
      (await testTool.rejectionOf(flowTasks.claim(id, { user: 'okan' }))) instanceof
        TaskNotAssignedError,
    );
    await flowTasks.claim(id, { user: 'mert' });
    const held = await testTool.rejectionOf(
      flowTasks.complete(id, { user: 'filiz', roles: ['finance'] }, 'approve'),
    );
    assert.ok(held instanceof TaskNotAssignedError);
    await flowTasks.release(id, { user: 'mert' });
    const delegated = await flowTasks.delegate(id, { user: 'mert' }, 'selin');
    assert.deepEqual(delegated.assignees.users, ['selin']);
    await flowTasks.complete(id, { user: 'selin' }, 'approve');
    assert.equal(await statusOf(run), 'completed');
  });

  test('[flow-t151] a quorum of answers decides, a decisive button at once, one answer per person', async () => {
    const board = { assignees: { users: ['ana', 'bo', 'cem'] }, quorum: 2, decisive: ['reject'] };
    const run = await flowEngine.start(approval(board), { input: claim });
    await flowTasks.complete(taskOf(run), { user: 'ana' }, 'approve');
    assert.equal(await statusOf(run), 'waiting');
    const twice = await testTool.rejectionOf(
      flowTasks.complete(taskOf(run), { user: 'ana' }, 'approve'),
    );
    assert.ok(twice instanceof TaskAnsweredError);
    await flowTasks.complete(taskOf(run), { user: 'bo' }, 'approve');
    assert.equal(await statusOf(run), 'completed');
    const vetoed = await flowEngine.start(approval(board), { input: claim });
    await flowTasks.complete(taskOf(vetoed), { user: 'cem' }, 'reject', { reason: 'too much' });
    assert.deepEqual(visited.slice(-1), ['refused']);
    assert.equal((await flowTasks.find(taskOf(vetoed)))?.result, 'reject');
  });

  test('[flow-t152] a deadline expires the task by timeout; cancelling it or its run closes it', async () => {
    const late = await flowEngine.start(approval(), { input: claim });
    await flowEngine.wake(late.id, new Date(Date.now() + 4 * DAY));
    const expired = await flowTasks.find(taskOf(late));
    assert.deepEqual(
      [expired?.status, expired?.result, visited.at(-1)],
      ['expired', 'timeout', 'escalated'],
    );
    const dropped = await flowEngine.start(approval(), { input: claim });
    await flowTasks.cancel(taskOf(dropped));
    assert.deepEqual([await statusOf(dropped), visited.at(-1)], ['completed', 'dropped']);
    const stopped = await flowEngine.start(approval(), { input: claim });
    await flowEngine.cancel(stopped.id);
    assert.equal((await flowTasks.find(taskOf(stopped)))?.status, 'cancelled');
    assert.equal((await flowTasks.inbox({ user: 'mert' })).pagination.total, 0);
  });

  test('[flow-t153] a task with one button, a fixed port as a button or no assignees is refused', () => {
    const problemOf = (blueprint: BlueprintJson): string => {
      try {
        flowEngine.check(blueprint);
        return '';
      } catch (e) {
        return String((e as DeveloperError).params['problem']);
      }
    };
    const withPorts = (ports: string[]): BlueprintJson => {
      const base = approval();
      return {
        ...base,
        nodes: base.nodes.map((n) =>
          n.id === 'approve'
            ? { ...n, ports: ports.map((name) => ({ name, kind: 'neutral' })) }
            : n,
        ),
        edges: base.edges.filter((e) => e.sourcePort !== 'approve' && e.sourcePort !== 'reject'),
      };
    };
    assert.match(problemOf(withPorts(['ok'])), /fewer than two buttons/);
    assert.match(problemOf(withPorts(['ok', 'timeout'])), /fixed port/);
    assert.match(problemOf(approval({ assignees: {} })), /no assignees/);
    assert.match(problemOf(approval({ decisive: ['veto'] })), /button veto/);
  });

  test('[flow-t182] the inbox shows only what the actor may answer; one who hands a task off no longer answers it', async () => {
    const run = await flowEngine.start(approval(), { input: claim });
    const id = taskOf(run);
    const total = async (actor: { user: string; roles?: string[] }): Promise<number> =>
      (await flowTasks.inbox(actor)).pagination.total;
    assert.equal(await total({ user: 'eda', roles: ['finance'] }), 0);
    await flowTasks.claim(id, { user: 'mert' });
    assert.deepEqual(
      [await total({ user: 'mert' }), await total({ user: 'filiz', roles: ['finance'] })],
      [1, 0],
    );
    await flowTasks.release(id, { user: 'mert' });
    const filiz = { user: 'filiz', roles: ['finance'] };
    await flowTasks.delegate(id, filiz, 'selin');
    assert.equal(await total(filiz), 0);
    const refused = await testTool.rejectionOf(flowTasks.complete(id, filiz, 'approve'));
    assert.ok(refused instanceof TaskNotAssignedError);
    await flowTasks.complete(id, { user: 'selin' }, 'approve');
    assert.equal(await statusOf(run), 'completed');
  });

  test('[flow-t200] a task reminds its people until its deadline; remind me later moves the next one', async () => {
    const scheduled: [string, string][] = [];
    const reminded: number[] = [];
    flowTasks.useDelayer({
      schedule: (target, at) => {
        scheduled.push([target, at]);
        return Promise.resolve();
      },
    });
    flowTasks.onRemind((task) => {
      reminded.push(task.reminded ?? 0);
    });
    const run = await flowEngine.start(approval({ remindMs: DAY }), { input: claim });
    const id = taskOf(run);
    const first = (await flowTasks.find(id))?.nextRemindAt ?? '';
    assert.deepEqual(scheduled, [[`task:${id}:remind`, first]]);
    await flowTasks.wake(`task:${id}:remind`, first);
    const second = (await flowTasks.find(id))?.nextRemindAt ?? '';
    assert.ok(second > first);
    const snoozed = await flowTasks.snooze(id, { user: 'mert' }, 5 * DAY);
    // The old time of the reminder is no longer due; the snoozed one is the last before the deadline.
    await flowTasks.wake(`task:${id}:remind`, second);
    await flowTasks.wake(`task:${id}:remind`, snoozed.nextRemindAt ?? '');
    const after = await flowTasks.find(id);
    assert.deepEqual([reminded, after?.reminded, after?.nextRemindAt], [[1, 2], 2, undefined]);
  });

  test('[flow-t201] an escalation adds its assignees after its time and tells the application', async () => {
    const escalated: string[][] = [];
    flowTasks.useDelayer({ schedule: () => Promise.resolve() });
    flowTasks.onEscalate((task) => {
      escalated.push([...(task.assignees.users ?? [])]);
    });
    const run = await flowEngine.start(
      approval({ escalations: [{ afterMs: DAY, assignees: { users: ['boss'] } }] }),
      { input: claim },
    );
    const id = taskOf(run);
    const early = await testTool.rejectionOf(flowTasks.complete(id, { user: 'boss' }, 'approve'));
    assert.ok(early instanceof TaskNotAssignedError);
    await flowTasks.wake(`task:${id}:escalate:0`, new Date(Date.now() + DAY).toISOString());
    await flowTasks.wake(`task:${id}:escalate:0`, new Date(Date.now() + DAY).toISOString());
    assert.deepEqual(escalated, [['mert', 'boss']]);
    await flowTasks.complete(id, { user: 'boss' }, 'approve');
    assert.equal(await statusOf(run), 'completed');
  });

  test('[flow-t202] publishing refuses a button of a task that leads nowhere', async () => {
    const base = approval();
    const free = { ...base, edges: base.edges.filter((e) => e.sourcePort !== 'reject') };
    const refused = await testTool.rejectionOf(flowEngine.checkPublishing(free));
    assert.deepEqual(
      [(refused as DeveloperError).code, (refused as DeveloperError).params['port']],
      ['leyyo.flow.engine.unconnected-port', 'reject'],
    );
    await flowEngine.checkPublishing(base);
  });

  test('[flow-t204] escalations come in the order of their time; snooze is checked and reminds a task once', async () => {
    flowTasks.useDelayer({ schedule: () => Promise.resolve() });
    const reminded: string[] = [];
    flowTasks.onRemind((task) => {
      reminded.push(task.id);
    });
    const run = await flowEngine.start(
      approval({
        escalations: [
          { afterMs: 2 * DAY, assignees: { users: ['ceo'] } },
          { afterMs: DAY, assignees: { users: ['boss'] } },
        ],
      }),
      { input: claim },
    );
    const id = taskOf(run);
    // A late delayer may wake the later escalation first: the earlier one still comes.
    await flowTasks.wake(`task:${id}:escalate:1`, new Date(Date.now() + 2 * DAY).toISOString());
    await flowTasks.wake(`task:${id}:escalate:0`, new Date(Date.now() + DAY).toISOString());
    await flowTasks.wake(`task:${id}:escalate:0`, new Date(Date.now() + DAY).toISOString());
    const escalated = await flowTasks.find(id);
    assert.deepEqual(
      [escalated?.assignees.users, escalated?.escalated, escalated?.escalatedSteps],
      [['mert', 'ceo', 'boss'], 2, [1, 0]],
    );
    const wrong = await testTool.rejectionOf(flowTasks.snooze(id, { user: 'mert' }, Number.NaN));
    assert.ok(wrong instanceof ValidationError);
    const snoozed = await flowTasks.snooze(id, { user: 'mert' }, DAY);
    await flowTasks.wake(`task:${id}:remind`, snoozed.nextRemindAt ?? '');
    await flowTasks.wake(`task:${id}:remind`, snoozed.nextRemindAt ?? '');
    const after = await flowTasks.find(id);
    assert.deepEqual([reminded, after?.reminded, after?.nextRemindAt], [[id], 1, undefined]);
  });

  test('[flow-t212] a workday calendar counts working hours, skipping nights, weekends and holidays', () => {
    const calendar = workdayCalendar({
      startHour: 9,
      endHour: 18,
      utcOffsetMinutes: 180,
      holidays: ['2026-10-29'],
    });
    const at = (iso: string, hours: number): string =>
      calendar.add(new Date(iso), hours * 3_600_000).toISOString();
    // Friday 2026-10-23, 17:00 in Istanbul (14:00 UTC): 1 hour today, 1 hour on Monday.
    assert.equal(at('2026-10-23T14:00:00.000Z', 2), '2026-10-26T07:00:00.000Z');
    // Wednesday 2026-10-28, 08:00 local: the day starts at 09:00; 9 hours fill it.
    assert.equal(at('2026-10-28T05:00:00.000Z', 9), '2026-10-28T15:00:00.000Z');
    // One more hour skips the holiday on Thursday: Friday 10:00 local.
    assert.equal(at('2026-10-28T05:00:00.000Z', 10), '2026-10-30T07:00:00.000Z');
  });

  test('[flow-t213] a task logs who did what and hands each entry to the application', async () => {
    flowTasks.useDelayer({ schedule: () => Promise.resolve() });
    const entries: TaskLogEntry[] = [];
    flowTasks.onLogged((_task, entry) => {
      entries.push(entry);
    });
    const run = await flowEngine.start(approval(), { input: claim });
    const id = taskOf(run);
    await flowTasks.claim(id, { user: 'mert' });
    await flowTasks.release(id, { user: 'mert' });
    await flowTasks.delegate(id, { user: 'mert' }, 'selin');
    await flowTasks.snooze(id, { user: 'selin' }, DAY);
    await flowTasks.complete(id, { user: 'selin' }, 'approve');
    const kinds = (await flowTasks.find(id))?.log?.map((e) => [
      e.kind,
      e.user ?? '',
      e.detail ?? '',
    ]);
    assert.deepEqual(kinds, [
      ['opened', '', ''],
      ['claimed', 'mert', ''],
      ['released', 'mert', ''],
      ['delegated', 'mert', 'selin'],
      ['snoozed', 'selin', ''],
      ['answered', 'selin', 'approve'],
      ['done', '', 'approve'],
    ]);
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['opened', 'claimed', 'released', 'delegated', 'snoozed', 'answered', 'done'],
    );
  });

  test("[flow-t222] cancelling a run cancels the callee it waits on and closes the callee's open task", async () => {
    const entries: string[] = [];
    flowTasks.onLogged((task, entry) => {
      entries.push(`${task.id} ${entry.kind}`);
    });
    await flowEngine.activate(approval());
    const parent = await flowEngine.start(
      {
        fqn: 'velo.office.Trip',
        version: 1,
        nodes: [
          {
            id: 'expense',
            connector: 'leyyo.flow.engine.FlowCall@1',
            inputs: { flow: 'velo.office.Expense@1', input: claim },
          },
          note('booked'),
        ],
        edges: [edge('expense', 'default', 'booked')],
      },
      { input: {} },
    );
    const callee = `${parent.id}:expense:1`;
    const task = `${callee}:approve:1`;
    assert.deepEqual(
      [
        parent.status,
        (await flowEngine.find(callee))?.status,
        (await flowTasks.find(task))?.status,
      ],
      ['waiting', 'waiting', 'open'],
    );
    const cancelled = await flowEngine.cancel(parent.id);
    const closed = await flowTasks.find(task);
    assert.deepEqual(
      [
        cancelled?.status,
        (await flowEngine.find(callee))?.status,
        closed?.status,
        closed?.result,
        closed?.log?.at(-1)?.kind,
      ],
      ['cancelled', 'cancelled', 'cancelled', 'cancelled', 'cancelled'],
    );
    assert.deepEqual(entries, [`${task} opened`, `${task} cancelled`]);
    // Neither run goes on: the task's `cancelled` port and the caller's next node stay unvisited.
    assert.deepEqual(visited, ['asked']);
    assert.equal((await flowTasks.inbox({ user: 'mert' })).pagination.total, 0);
  });
});
