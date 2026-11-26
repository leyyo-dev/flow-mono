import { afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { entityContext } from '@leyyo/entity';
import { MemoryEntityStore } from '@leyyo/entity/testing';
import { entityTableStore } from '@leyyo/flow-entity';
import { flowEngine } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

// Finance keeps the tax rates as a named table; the pricing flow reads them by name.
const tables = entityTableStore();
const pricing: BlueprintJson = {
  fqn: 'velo.shop.Tax',
  version: 1,
  nodes: [
    {
      id: 'tax',
      connector: 'leyyo.flow.engine.Lookup@1',
      inputs: { key: '{{$input.country}}', table: 'velo.tax.Rates@2' },
    },
  ],
  edges: [],
};

beforeAll(async () => {
  await MemoryEntityStore.create().attach().connect();
  entityContext.use({ client: () => 'finance', user: () => 'ece' });
});

afterEach(() => {
  flowEngine.$testReset();
});

describe('named tables on entities', () => {
  test('[flow-t194] a named table is kept by its version and read by the nodes; a kept version never changes', async () => {
    await tables.save('velo.tax.Rates@2', { TR: 0.2, NL: 0.21 });
    // The same table with its keys in another order is the same table (a jsonb store reorders).
    await tables.save('velo.tax.Rates@2', { NL: 0.21, TR: 0.2 });
    flowEngine.use({ tables });
    const run = await flowEngine.start(pricing, { input: { country: 'NL' } });
    assert.deepEqual(run.outputs['tax'], { value: 0.21 });
    const changed = await testTool.rejectionOf(tables.save('velo.tax.Rates@2', { TR: 0.18 }));
    assert.equal((changed as DeveloperError).code, 'leyyo.flow.entity.changed-table');
    const unnamed = await testTool.rejectionOf(tables.save('velo.tax.Rates', {}));
    assert.equal((unnamed as DeveloperError).code, 'leyyo.flow.entity.invalid-table-ref');
    assert.equal(await tables.find('velo.tax.Rates@3'), undefined);
  });
});
