import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, getFqn, DeveloperError } from '@leyyo/core';
import { flowConnectors, flowEngine } from '@leyyo/flow-engine';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';

// The shop prices an order: the tax rate of the country, then the discount of the customer.
const FQN = defineNamespace('velo.shop');
const seen: unknown[] = [];

const node = (id: string, connector: string, inputs: Record<string, unknown> = {}): NodeJson => ({
  id,
  connector,
  inputs,
});
const edge = (source: string, sourcePort: string, target: string): EdgeJson => ({
  id: `${source}-${sourcePort}-${target}`,
  source,
  sourcePort,
  target,
});
const keep = (id: string, value: string): NodeJson => node(id, 'velo.shop.Keep@1', { value });

const discounts = (hitPolicy: string): Record<string, unknown> => ({
  columns: [
    { name: 'tier', value: '{{$input.tier}}' },
    { name: 'total', value: '{{$input.total}}' },
  ],
  table: {
    hitPolicy,
    rows: [
      { when: { tier: { op: 'eq', values: ['vip'] }, total: '-' }, then: { percent: 15 } },
      { when: { tier: '-', total: { op: 'gte', values: [500] } }, then: { percent: 10 } },
      {
        when: { tier: { op: 'in', values: ['new'] }, total: { op: 'lt', values: [500] } },
        then: { percent: 5 },
      },
    ],
  },
});

/** Each variant of the pricing flow is a version of its own: a version never changes. */
let versions = 0;
/** The tax rate by a lookup, then the discount by a decision table. */
const pricing = (
  table: Record<string, unknown>,
  lookup: Record<string, unknown> = {},
): BlueprintJson => ({
  fqn: 'velo.shop.Price',
  version: ++versions,
  nodes: [
    node('tax', 'leyyo.flow.engine.Lookup@1', {
      key: '{{$input.country}}',
      table: { TR: 0.2, NL: 0.21 },
      ...lookup,
    }),
    node('discount', 'leyyo.flow.engine.DecisionTable@1', table),
    keep('priced', '{{tax.value}} {{discount.percent}}'),
    keep('unknown', 'no tax for {{tax.key}}'),
    keep('full', 'no discount'),
  ],
  edges: [
    edge('tax', 'default', 'discount'),
    edge('tax', 'missing', 'unknown'),
    edge('discount', 'default', 'priced'),
    edge('discount', 'no-match', 'full'),
  ],
});

beforeEach(() => {
  flowConnectors.attach({
    fqn: FQN.of('Keep'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: ({ input }) => {
      seen.push((input as { value: unknown }).value);
      return {};
    },
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  seen.length = 0;
});

describe('tables', () => {
  test('[flow-t162] a lookup maps a key, else its default, else leads by missing; tables kept by name', async () => {
    await flowEngine.start(pricing(discounts('first')), {
      input: { country: 'NL', tier: 'vip', total: 900 },
    });
    await flowEngine.start(pricing(discounts('first')), { input: { country: 'DE', tier: 'vip' } });
    await flowEngine.start(pricing(discounts('first'), { default: 0.19 }), {
      input: { country: 'DE', tier: 'vip' },
    });
    flowEngine.use({
      tables: {
        find: (ref) => Promise.resolve(ref === 'velo.tax.Rates@2' ? { DE: 0.19 } : undefined),
      },
    });
    await flowEngine.start(pricing(discounts('first'), { table: 'velo.tax.Rates@2' }), {
      input: { country: 'DE', tier: 'vip' },
    });
    assert.deepEqual(seen, ['0.21 15', 'no tax for DE', '0.19 15', '0.19 15']);
  });

  test('[flow-t163] a decision table by hit policy: first, all, and no match', async () => {
    const run = (hitPolicy: string, input: Record<string, unknown>) =>
      flowEngine.start(pricing(discounts(hitPolicy)), { input: { country: 'TR', ...input } });
    await run('first', { tier: 'vip', total: 900 });
    await run('first', { tier: 'regular', total: 100 });
    const all = await run('all', { tier: 'vip', total: 900 });
    assert.deepEqual(seen, ['0.2 15', 'no discount', '0.2 ']);
    assert.deepEqual(all.outputs['discount'], { results: [{ percent: 15 }, { percent: 10 }] });
  });

  test('[flow-t164] a unique table that matches twice fails the run; a bad table is refused', async () => {
    const failed = await flowEngine.start(pricing(discounts('unique')), {
      input: { country: 'TR', tier: 'vip', total: 900 },
    });
    assert.deepEqual([failed.status, failed.error?.name], ['failed', getFqn(DeveloperError)]);
    const problemOf = (table: Record<string, unknown>): string => {
      try {
        flowEngine.check(pricing(table));
        return '';
      } catch (e) {
        return String((e as DeveloperError).params['problem']);
      }
    };
    assert.match(problemOf({ ...discounts('first'), columns: [] }), /no columns/);
    assert.match(problemOf(discounts('most')), /hit policy most/);
    const rows = [{ when: { size: { op: 'eq', values: [1] } }, then: {} }];
    assert.match(problemOf({ ...discounts('first'), table: { rows } }), /column size/);
    const odd = [{ when: { tier: { op: 'near', values: [1] } }, then: {} }];
    assert.match(problemOf({ ...discounts('first'), table: { rows: odd } }), /operator near/);
  });
});
