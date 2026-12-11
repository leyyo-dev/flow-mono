import { afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { entityContext } from '@leyyo/entity';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { FlowBlueprintEntity, FlowTableEntity, FlowTaskEntity } from '@leyyo/flow-entity';
import {
  flowBlueprintStores,
  flowEngine,
  flowTableStores,
  flowTaskStores,
} from '@leyyo/flow-engine';

// The shop keeps the blueprints, the human tasks and the named tables of its flows on entities.

beforeAll(async () => {
  await MemoryRecordStore.create().attach().connect();
  entityContext.use({ client: () => 'shop', user: () => 'mina' });
});

afterEach(() => {
  flowEngine.$testReset();
});

describe('the setups on entities', () => {
  test('[flow-t281] each setup attaches its store to the registry of its kind by name', async () => {
    const blueprints = FlowBlueprintEntity.create().configure({ store: 'main' }).attach();
    const tasks = FlowTaskEntity.create().configure({ store: 'main' }).attach();
    const tables = FlowTableEntity.create('rates').configure({ store: 'main' }).attach();
    assert.equal(flowBlueprintStores.get(), blueprints);
    assert.equal(flowTaskStores.get(), tasks);
    assert.equal(flowTableStores.get('rates'), tables);
    assert.deepEqual(flowTableStores.names, ['rates']);
    await tables.save('velo.tax.Rates@2', { NL: 0.21 });
    assert.deepEqual(await flowTableStores.get('rates').find('velo.tax.Rates@2'), { NL: 0.21 });
  });

  test('[flow-t282] a setup is configured once before it attaches; a taken name is refused', () => {
    const tasks = FlowTaskEntity.create().configure({});
    assert.throws(() => tasks.configure({}), { code: 'leyyo.flow.entity.configured' });
    assert.throws(() => FlowBlueprintEntity.create().attach(), {
      code: 'leyyo.flow.entity.not-configured',
    });
    tasks.attach();
    assert.throws(() => FlowTaskEntity.create().configure({}).attach(), {
      code: 'leyyo.flow.engine.name-taken',
    });
  });
});
