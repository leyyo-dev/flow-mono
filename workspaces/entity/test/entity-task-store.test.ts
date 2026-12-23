import { afterEach, beforeAll, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { entityContext, repositories } from '@leyyo/entity';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { FlowTaskEntity, FlowTaskRecord } from '@leyyo/flow-entity';
import { flowEngine, flowTasks, TaskChangedError, type TaskStore } from '@leyyo/flow-engine';
import { FlowRunRecords } from '@leyyo/flow-records';
import type { BlueprintJson } from '@leyyo/flow-types';

// The workshop of Velo asks a mechanic or the workshop group to check a returned bike.
const inspection: BlueprintJson = {
  fqn: 'velo.workshop.Inspect',
  version: 1,
  nodes: [
    {
      id: 'check',
      connector: 'leyyo.flow.engine.Task@1',
      ports: [
        { name: 'fit', kind: 'positive' },
        { name: 'repair', kind: 'negative' },
      ],
      inputs: { assignees: { users: ['{{$input.mechanic}}'], groups: ['workshop'] } },
    },
  ],
  edges: [],
};
let tasks: TaskStore;

beforeAll(async () => {
  // The table prefix of the run records is read from the config; outside a lifecycle the tests load it.
  if (!config.isLoaded) {
    config.load({ sources: [testTool.source({})] });
  }
  await MemoryRecordStore.create().attach().connect();
  entityContext.use({ client: () => 'workshop', user: () => 'deniz' });
});

beforeEach(() => {
  FlowRunRecords.create().configure({ store: 'main' }).attach();
  tasks = FlowTaskEntity.create().configure({ store: 'main' }).attach();
});

afterEach(() => {
  flowEngine.$testReset();
});

describe('human tasks on entities', () => {
  test('[flow-t155] the inbox queries open task records by user and group; a stale write is refused', async () => {
    const run = await flowEngine.start(inspection, { input: { mechanic: 'umut' } });
    const id = `${run.id}:check:1`;
    const [byUser, byGroup, other] = await Promise.all([
      flowTasks.inbox({ user: 'umut' }),
      flowTasks.inbox({ user: 'arda', groups: ['workshop'] }),
      flowTasks.inbox({ user: 'arda', roles: ['sales'] }),
    ]);
    assert.deepEqual(
      [byUser.items.map((t) => t.id), byGroup.pagination.total, other.pagination.total],
      [[id], 1, 0],
    );
    const task = await tasks.find(id);
    assert.ok(task !== undefined);
    await flowTasks.complete(id, { user: 'arda', groups: ['workshop'] }, 'fit');
    const stale = await testTool.rejectionOf(tasks.update(task));
    assert.ok(stale instanceof TaskChangedError);
    assert.deepEqual(
      [(await flowEngine.find(run.id))?.status, (await flowTasks.inbox({ user: 'umut' })).items],
      ['completed', []],
    );
  });

  test('[flow-t290] a task answered between two pages of the inbox hides no other open task', async () => {
    const ids: string[] = [];
    for (let index = 0; index < 120; index++) {
      const run = await flowEngine.start(inspection, { input: { mechanic: 'umut' } });
      ids.push(`${run.id}:check:1`);
    }
    const repo = repositories.find(FlowTaskRecord);
    assert.ok(repo !== undefined);
    const list = repo.list.bind(repo);
    let answered = '';
    const spy = vi.spyOn(repo, 'list').mockImplementation(async (...args) => {
      const page = await list(...args);
      if (answered === '') {
        // A mechanic answers a task of the first page while the second one is read.
        answered = String(page.items[3]?.['id']);
        await flowTasks.complete(answered, { user: 'umut' }, 'fit');
      }
      return page;
    });
    try {
      const inbox = await tasks.findOpen({ user: 'umut' }, { limit: 200, offset: 0 });
      const found = new Set(inbox.items.map((t) => t.id));
      assert.deepEqual(
        ids.filter((id) => id !== answered && !found.has(id)),
        [],
      );
    } finally {
      spy.mockRestore();
    }
  });
});
