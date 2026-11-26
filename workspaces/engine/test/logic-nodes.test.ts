import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace } from '@leyyo/core';
import { flowConnectors, flowEngine } from '@leyyo/flow-engine';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';

// The web shop of Velo routes an order: VIPs in the Netherlands and Türkiye to a manager, the
// rest by their size; two checks run side by side and meet before the order is packed.
const FQN = defineNamespace('velo.shop');
const visited: string[] = [];

const node = (
  id: string,
  connector: string,
  inputs: Record<string, unknown> = {},
  ports?: string[],
): NodeJson => ({
  id,
  connector,
  inputs,
  ...(ports === undefined ? {} : { ports: ports.map((name) => ({ name, kind: 'neutral' })) }),
});
const step = (id: string): NodeJson => node(id, 'velo.shop.Note@1', { text: id });
const edge = (source: string, sourcePort: string, target: string): EdgeJson => ({
  id: `${source}-${sourcePort}-${target}`,
  source,
  sourcePort,
  target,
});
const run = (nodes: NodeJson[], edges: EdgeJson[], input: unknown) =>
  flowEngine.start({ fqn: 'velo.shop.Route', version: 1, nodes, edges } satisfies BlueprintJson, {
    input,
  });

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

describe('logic nodes', () => {
  const ifNode = node(
    'route',
    'leyyo.flow.engine.If@1',
    {
      branches: [
        {
          port: 'manager',
          all: [{ value: '{{$input.tier}}', op: 'eq', values: ['vip'] }],
          any: [{ value: '{{$input.country}}', op: 'in', values: ['NL', 'TR'] }],
        },
        { port: 'large', all: [{ value: '{{$input.total}}', op: 'gte', values: [1000] }] },
      ],
    },
    ['manager', 'large'],
  );
  const ifEdges = [
    edge('route', 'manager', 'to-manager'),
    edge('route', 'large', 'to-warehouse'),
    edge('route', 'default', 'to-shop'),
  ];
  const ifNodes = [ifNode, step('to-manager'), step('to-warehouse'), step('to-shop')];

  test('[flow-t91] If leaves by the first branch that holds, else by default', async () => {
    await run(ifNodes, ifEdges, { tier: 'vip', country: 'TR', total: 50 });
    await run(ifNodes, ifEdges, { tier: 'vip', country: 'DE', total: 1500 });
    await run(ifNodes, ifEdges, { tier: 'basic', country: 'NL', total: 20 });
    assert.deepEqual(visited, ['to-manager', 'to-warehouse', 'to-shop']);
  });

  test('[flow-t92] Switch leaves by the case that holds the value, else by default', async () => {
    const nodes = [
      node(
        'size',
        'leyyo.flow.engine.Switch@1',
        {
          value: '{{$input.size}}',
          cases: [
            { port: 'small', values: ['xs', 's'] },
            { port: 'big', values: ['l', 'xl'] },
          ],
        },
        ['small', 'big'],
      ),
      step('small-box'),
      step('big-box'),
      step('ask'),
    ];
    const edges = [
      edge('size', 'small', 'small-box'),
      edge('size', 'big', 'big-box'),
      edge('size', 'default', 'ask'),
    ];
    await run(nodes, edges, { size: 's' });
    await run(nodes, edges, { size: 'xl' });
    await run(nodes, edges, { size: 'm' });
    assert.deepEqual(visited, ['small-box', 'big-box', 'ask']);
  });

  test('[flow-t94] Merge all waits for every entering edge, then goes on once', async () => {
    const result = await run(
      [
        step('start'),
        step('check-stock'),
        step('check-payment'),
        node('join', 'leyyo.flow.engine.Merge@1', { mode: 'all' }),
        step('pack'),
      ],
      [
        edge('start', 'default', 'check-stock'),
        edge('start', 'default', 'check-payment'),
        edge('check-stock', 'default', 'join'),
        edge('check-payment', 'default', 'join'),
        edge('join', 'default', 'pack'),
      ],
      {},
    );
    assert.deepEqual(visited, ['start', 'check-stock', 'check-payment', 'pack']);
    assert.deepEqual(result.outputs['join'], { arrived: ['check-stock', 'check-payment'] });
  });

  test('[flow-t95] Merge any goes on with the first arrival and holds the later ones', async () => {
    await run(
      [
        step('start'),
        step('mail'),
        step('sms'),
        node('first', 'leyyo.flow.engine.Merge@1', { mode: 'any' }),
        step('done'),
      ],
      [
        edge('start', 'default', 'mail'),
        edge('start', 'default', 'sms'),
        edge('mail', 'default', 'first'),
        edge('sms', 'default', 'first'),
        edge('first', 'default', 'done'),
      ],
      {},
    );
    assert.deepEqual(visited, ['start', 'mail', 'sms', 'done']);
  });

  test('[flow-t96] node ports only for a connector with dynamicPorts, and logic nodes are described', () => {
    assert.throws(() => {
      flowEngine.check({
        fqn: 'velo.shop.Bad',
        version: 1,
        nodes: [node('n', 'velo.shop.Note@1', {}, ['extra'])],
        edges: [],
      });
    }, /does not take/);
    const logic = flowConnectors.describe().filter((d) => d.kind === 'logic');
    assert.deepEqual(
      logic.map((d) => [d.fqn, d.dynamicPorts]),
      [
        ['leyyo.flow.engine.Foreach', false],
        ['leyyo.flow.engine.While', false],
        ['leyyo.flow.engine.Delay', false],
        ['leyyo.flow.engine.Wait', false],
        ['leyyo.flow.engine.If', true],
        ['leyyo.flow.engine.Switch', true],
        ['leyyo.flow.engine.Merge', false],
        ['leyyo.flow.engine.FlowCall', false],
        ['leyyo.flow.engine.Task', true],
      ],
    );
  });

  test('[flow-t97] an unknown operator of an If, in any branch, is refused when the blueprint is checked', () => {
    const blueprint = {
      fqn: 'velo.shop.Route',
      version: 1,
      nodes: [
        node(
          'route',
          'leyyo.flow.engine.If@1',
          {
            branches: [
              { port: 'x', all: [{ value: 1, op: 'eq', values: [1] }] },
              { port: 'y', all: [{ value: 1, op: 'near' }] },
            ],
          },
          ['x', 'y'],
        ),
      ],
      edges: [],
    } satisfies BlueprintJson;
    assert.throws(() => {
      flowEngine.check(blueprint);
    }, /unknown operator "near"/);
  });

  test('[flow-t184] a logic input a reference left empty is invalid-logic and fails the run, error edge or not', async () => {
    const failed = await run(
      [
        node('pick', 'leyyo.flow.engine.Foreach@1', { items: '{{$input.missing}}' }),
        step('fallback'),
      ],
      [edge('pick', 'error', 'fallback')],
      {},
    );
    assert.deepEqual(
      [failed.status, failed.error?.name, visited],
      ['failed', 'leyyo.core.DeveloperError', []],
    );
  });
});
