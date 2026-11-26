import { afterEach, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import { entityContext } from '@leyyo/entity';
import { MemoryEntityStore } from '@leyyo/entity/testing';
import { entityRunStore, entityTaskStore } from '@leyyo/flow-entity';
import { flowEngine, flowTasks, TaskChangedError } from '@leyyo/flow-engine';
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
const tasks = entityTaskStore();

beforeAll(async () => {
  await MemoryEntityStore.create().attach().connect();
  entityContext.use({ client: () => 'workshop', user: () => 'deniz' });
});

beforeEach(() => {
  flowEngine.use({ runs: entityRunStore() });
  flowTasks.use(tasks);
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
});
