import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { flowConnectors, flowEngine } from '@leyyo/flow-engine';
import {
  ExpressionFailedError,
  ExpressionLimitError,
  flowExpressions,
} from '@leyyo/flow-expression';
import type { BlueprintJson } from '@leyyo/flow-types';

// The shop totals an order and builds the line of its invoice with expressions.
const order = {
  customer: { name: 'Ada' },
  items: [
    { sku: 'bell', price: 12, qty: 2 },
    { sku: 'lamp', price: 30, qty: 1 },
  ],
};

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
});

describe('expressions', () => {
  test('[flow-t166] an expression computes a value over the values it is given', async () => {
    assert.equal(await flowExpressions.evaluate('$sum(items.(price * qty))', order), 54);
    assert.deepEqual(await flowExpressions.evaluate('items[price > 20].sku', order), 'lamp');
    assert.equal(
      await flowExpressions.evaluate(
        'customer.name & " pays " & $string($sum(items.price))',
        order,
      ),
      'Ada pays 42',
    );
    assert.equal(await flowExpressions.evaluate('missing.field', order), null);
  });

  test('[flow-t167] the Expression node reads its values from references and answers { value }', async () => {
    const blueprint: BlueprintJson = {
      fqn: 'velo.shop.Total',
      version: 1,
      nodes: [
        {
          id: 'total',
          connector: 'leyyo.flow.expression.Expression@1',
          inputs: {
            expression: '$sum(items.(price * qty))',
            values: { items: '{{$input.items}}' },
          },
        },
      ],
      edges: [],
    };
    const run = await flowEngine.start(blueprint, { input: order });
    assert.deepEqual([run.status, run.outputs['total']], ['completed', { value: 54 }]);
  });

  test('[flow-t168] a broken expression is refused by the check; a failing one is ExpressionFailedError', async () => {
    assert.match(flowExpressions.check('$sum(items.') ?? '', /does not compile/);
    assert.match(flowExpressions.check('x'.repeat(4001)) ?? '', /longer than 4000/);
    assert.throws(
      () => {
        flowEngine.check({
          fqn: 'velo.shop.Broken',
          version: 1,
          nodes: [
            {
              id: 'e',
              connector: 'leyyo.flow.expression.Expression@1',
              inputs: { expression: '(' },
            },
          ],
          edges: [],
        });
      },
      (e: unknown) => (e as DeveloperError).code === 'leyyo.flow.engine.invalid-blueprint',
    );
    const failed = await testTool.rejectionOf(flowExpressions.evaluate('"a" + 1'));
    assert.ok(failed instanceof ExpressionFailedError);
  });

  test('[flow-t181] a reference inside an expression is refused; values come in through values', () => {
    assert.throws(
      () => {
        flowEngine.check({
          fqn: 'velo.shop.Rate',
          version: 1,
          nodes: [
            {
              id: 'e',
              connector: 'leyyo.flow.expression.Expression@1',
              inputs: { expression: 'total * {{$input.rate}}', values: { total: 10 } },
            },
          ],
          edges: [],
        });
      },
      (e: unknown) =>
        String((e as DeveloperError).params['problem']).includes('reference in expression'),
    );
  });

  test('[flow-t306] an expression that runs away is stopped at its limit, while the event loop goes on', async () => {
    let ticks = 0;
    const clock = setInterval(() => ticks++, 10);
    try {
      const stopped = await Promise.all(
        [
          // An endless recursion, a regular expression that backtracks, a text that fills the memory.
          ['($f := function($n) { $f($n + 1) }; $f(0))', {}],
          ['$contains(v, /^(a+)+$/)', { v: `${'a'.repeat(40)}!` }],
          ['$length($pad("a", 200000000))', {}],
        ].map(([expression, values]) =>
          testTool.rejectionOf(flowExpressions.evaluate(expression as string, values)),
        ),
      );
      const limits = stopped.map((e) => {
        assert.ok(e instanceof ExpressionLimitError, String(e));
        return e.params['limit'];
      });
      assert.deepEqual(limits, ['time', 'time', 'memory']);
      assert.ok(ticks > 50, `only ${String(ticks)} ticks`);
    } finally {
      clearInterval(clock);
    }
  }, 20_000);

  test('[flow-t307] expressions side by side each get their own answer, also after one was stopped', async () => {
    const totals = await Promise.all(
      Array.from({ length: 40 }, (_, n) => flowExpressions.evaluate('n * 2', { n })),
    );
    assert.deepEqual(
      totals,
      Array.from({ length: 40 }, (_, n) => n * 2),
    );
    // A value a process cannot take fails that expression only.
    const failed = await testTool.rejectionOf(flowExpressions.evaluate('n', { n: () => 1 }));
    assert.ok(failed instanceof ExpressionFailedError);
    assert.equal(await flowExpressions.evaluate('n', { n: 3 }), 3);
  });
});
