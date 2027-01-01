import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { connections, tasks } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { entityContext, entitySchema, EntitySchemaHost, repositories } from '@leyyo/entity';
import {
  FlowBlueprintEntity,
  FlowBlueprintRecord,
  flowBlueprints,
  FlowTableEntity,
  FlowTaskEntity,
  type EntityTableStore,
} from '@leyyo/flow-entity';
import { flowRecoveries } from '@leyyo/flow';
import { flowEngine, flowTasks } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';
import { recordStores, RecordStoreHost } from '@leyyo/record';
import { SqliteRecordStore } from '@leyyo/record-sqlite';
import { SqlSqlite } from '@leyyo/sql-sqlite';

// The shop keeps its flows in SQLite, which makes no table by itself: the start or the schema step
// has to know the three collections before anything is written.
const COLLECTIONS = ['leyyo_flow_blueprints', 'leyyo_flow_tables', 'leyyo_flow_tasks'];

const approval: BlueprintJson = {
  fqn: 'velo.shop.Approval',
  version: 1,
  nodes: [
    {
      id: 'ask',
      connector: 'leyyo.flow.engine.Task@1',
      ports: [
        { name: 'approve', kind: 'positive' },
        { name: 'reject', kind: 'negative' },
      ],
      inputs: {
        title: 'Approve the order',
        assignees: { users: ['mina'] },
      },
    },
  ],
  edges: [],
};

let database: SqlSqlite;
let count = 0;

/** Attaches the three setups, as an application does at its import. */
const attachAll = (): EntityTableStore => {
  FlowBlueprintEntity.create().configure({ store: 'main' }).attach();
  FlowTaskEntity.create().configure({ store: 'main' }).attach();
  return FlowTableEntity.create().configure({ store: 'main' }).attach();
};

beforeEach(async () => {
  database = SqlSqlite.create(`flows-${String((count += 1))}`)
    .configure({ file: ':memory:' })
    .attach();
  await database.connect();
  SqliteRecordStore.create().database(database).attach();
  entityContext.use({ client: () => 'shop', user: () => 'mina' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  flowEngine.$testReset();
  entitySchema.$testReset();
  repositories.$testReset();
  await database.close();
  recordStores.$testReset();
  connections.$testReset();
});

describe('the collections of the flows in the entity schema', () => {
  test('[flow-t423] after the start of an application on SQLite a draft, a human task and a named table are kept', async () => {
    const tables = attachAll();
    const lifecycle = testTool.lifecycle([RecordStoreHost, EntitySchemaHost]);
    await lifecycle.start();
    try {
      // The round of the recovery that reads the published flows.
      await flowRecoveries.runAll();
      await flowBlueprints.saveDraft(approval);
      assert.equal(
        (await repositories.find(FlowBlueprintRecord)?.find('velo.shop.Approval@1'))?.['status'],
        'draft',
      );
      const run = await flowEngine.start({ ...approval, version: 2 });
      assert.deepEqual(
        (await flowTasks.inbox({ user: 'mina' })).items.map((t) => t.id),
        [`${run.id}:ask:1`],
      );
      await tables.save('velo.tax.Rates@2', { NL: 0.21 });
      assert.deepEqual(await tables.find('velo.tax.Rates@2'), { NL: 0.21 });
    } finally {
      await lifecycle.stop();
    }
  });

  test('[flow-t424] entity.schema --dry-run lists the three collections once the setups are attached', async () => {
    attachAll();
    const written = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    tasks.$testRequest('entity.schema', ['--dry-run']);
    try {
      await testTool.lifecycle([RecordStoreHost, EntitySchemaHost]).start();
      const out = written.mock.calls.map((c) => String(c[0])).join('');
      assert.deepEqual(
        COLLECTIONS.filter((c) => !out.includes(`collection ${c}`)),
        [],
        out,
      );
    } finally {
      tasks.$testReset();
    }
  });

  test('[flow-t425] after $testReset the setups attach again; another place for the same records is refused', () => {
    attachAll();
    flowEngine.$testReset();
    attachAll();
    assert.throws(
      () => FlowTaskEntity.create('archive').configure({ tasks: 'old_tasks' }).attach(),
      { code: 'leyyo.flow.entity.second-place' },
    );
    flowEngine.$testReset();
    repositories.$testReset();
    FlowTaskEntity.create('archive').configure({ tasks: 'old_tasks' }).attach();
    assert.deepEqual(
      entitySchema.plan().map((c) => c.collection),
      ['old_tasks'],
    );
  });
});
