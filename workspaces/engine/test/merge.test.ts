import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, getFqn } from '@leyyo/core';
import {
  flowConnectors,
  flowEngine,
  flowRunStores,
  MergeIncompleteError,
  type FlowRun,
  type RunStore,
} from '@leyyo/flow-engine';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';

// The web shop of Velo packs an order once its checks came together; a check that never comes must
// never look like a packed order.
const FQN = defineNamespace('velo.shop');
const visited: string[] = [];
let runs: RunStore;

const node = (
  id: string,
  connector: string,
  inputs: Record<string, unknown> = {},
  ports: readonly string[] = [],
): NodeJson => ({
  id,
  connector: connector.includes('.') ? connector : `leyyo.flow.engine.${connector}@1`,
  inputs,
  ...(ports.length === 0 ? {} : { ports: ports.map((name) => ({ name, kind: 'neutral' })) }),
});
const note = (id: string): NodeJson => node(id, 'velo.shop.Note@1', { text: id });
/** An If that leaves by `yes` when the value is true. */
const ifNode = (id: string, value: unknown): NodeJson =>
  node(id, 'If', { branches: [{ port: 'yes', all: [{ value, op: 'true' }] }] }, ['yes']);
/** Edges written as `source.port>target`; the port is `default` when left out. */
const edges = (...list: readonly string[]): EdgeJson[] =>
  list.map((text) => {
    const [left = '', target = ''] = text.split('>');
    const [source = '', sourcePort = 'default'] = left.split('.');
    return { id: text, source, sourcePort, target };
  });
const flow = (nodes: NodeJson[], list: EdgeJson[]): BlueprintJson => ({
  fqn: 'velo.shop.Pack',
  version: 1,
  nodes,
  edges: list,
});
const count = (id: string): number => visited.filter((v) => v === id).length;

beforeEach(() => {
  runs = flowRunStores.attachMemory();
  flowEngine.use({ delayer: { schedule: () => Promise.resolve() } });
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
  flowConnectors.attach({
    fqn: FQN.of('Broken'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: () => Promise.reject(new MergeIncompleteError({ node: 'x', id: 'x', missing: 'x' })),
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
});

describe('merges whose branches do not all come', () => {
  const exclusive = (mode: string): BlueprintJson =>
    flow(
      [
        ifNode('route', '{{$input.isVip}}'),
        note('a'),
        note('b'),
        node('join', 'Merge', { mode }),
        note('pack'),
      ],
      edges('route.yes>a', 'route>b', 'a>join', 'b>join', 'join>pack'),
    );

  test('[flow-t308] a run whose Merge all waits for a branch an If did not choose fails with MergeIncompleteError, never completed', async () => {
    const run = await flowEngine.start(exclusive('all'), { input: { isVip: true } });
    assert.deepEqual(
      [run.status, run.error?.name, run.error?.node, visited],
      ['failed', getFqn(MergeIncompleteError), 'join', ['a']],
    );
    assert.match(run.error?.message ?? '', /join.* b;/);
    const simulated = await flowEngine.simulate(exclusive('all'), { input: { isVip: true } });
    assert.deepEqual(
      [simulated.status, simulated.error?.name],
      ['failed', getFqn(MergeIncompleteError)],
    );
    visited.length = 0;
    const any = await flowEngine.start(
      { ...exclusive('any'), version: 2 },
      { input: { isVip: true } },
    );
    assert.deepEqual([any.status, visited], ['completed', ['a', 'pack']]);
  });

  test('[flow-t309] a branch that left by its error edge fails the Merge all it never reached', async () => {
    const run = await flowEngine.start(
      flow(
        [
          note('start'),
          note('stock'),
          node('pay', 'velo.shop.Broken@1'),
          node('join', 'Merge'),
          note('pack'),
          note('tell'),
        ],
        edges('start>stock', 'start>pay', 'stock>join', 'pay>join', 'pay.error>tell', 'join>pack'),
      ),
    );
    assert.deepEqual(
      [run.status, run.error?.name, visited],
      ['failed', getFqn(MergeIncompleteError), ['start', 'stock', 'tell']],
    );
  });

  test('[flow-t310] a branch that came twice does not stand in for the one still to come', async () => {
    const start = await flowEngine.start(
      flow(
        [
          note('start'),
          node('parts', 'Foreach', { items: [1, 2] }),
          note('check'),
          node('paid', 'Wait', { signal: 'paid', key: 'o-1' }),
          node('join', 'Merge'),
          note('pack'),
        ],
        edges(
          'start>parts',
          'start>paid',
          'parts.each>check',
          'check>parts',
          'check>join',
          'paid>join',
          'join>pack',
        ),
      ),
    );
    assert.deepEqual([start.status, count('pack')], ['waiting', 0]);
    await flowEngine.signal('paid', 'o-1');
    const run = await flowEngine.find(start.id);
    // Packed once; the second check is an arrival no payment ever joins, so the run says so.
    assert.deepEqual(
      [run?.status, run?.error?.name, count('pack')],
      ['failed', getFqn(MergeIncompleteError), 1],
    );
  });

  test('[flow-t311] two edges from the ports of one node are two arrivals of their own', async () => {
    const run = await flowEngine.start(
      flow(
        [
          note('start'),
          ifNode('gift', true),
          note('wrap'),
          note('stock'),
          node('join', 'Merge'),
          note('pack'),
        ],
        edges(
          'start>gift',
          'gift.yes>wrap',
          'gift.yes>join',
          'gift>join',
          'wrap>join',
          'join>pack',
        ),
      ),
    );
    assert.deepEqual([run.status, count('pack')], ['failed', 0]);
    assert.match(run.error?.message ?? '', /still waits for gift;/);
  });

  test('[flow-t312] Merge any in a loop goes on once in every round, with branches side by side or exclusive', async () => {
    const sideBySide = await flowEngine.start(
      flow(
        [
          note('start'),
          node('each', 'Foreach', { items: [1, 2, 3, 4] }),
          note('fast'),
          note('slow-1'),
          note('slow-2'),
          note('slow-3'),
          node('first', 'Merge', { mode: 'any' }),
          note('book'),
        ],
        edges(
          'start>each',
          'each.each>fast',
          'each.each>slow-1',
          'slow-1>slow-2',
          'slow-2>slow-3',
          'fast>first',
          'slow-3>first',
          'first>book',
          'book>each',
        ),
      ),
    );
    assert.deepEqual(
      [sideBySide.status, count('fast'), count('slow-3'), count('book')],
      ['completed', 4, 4, 4],
    );
    visited.length = 0;
    const branches = [
      { port: 'yes', all: [{ value: '{{each.index}}', op: 'in', values: [0, 2] }] },
    ];
    const exclusiveLoop = await flowEngine.start({
      ...flow(
        [
          note('start'),
          node('each', 'Foreach', { items: [1, 2, 3, 4] }),
          node('route', 'If', { branches }, ['yes']),
          note('a'),
          note('b'),
          node('first', 'Merge', { mode: 'any' }),
          note('book'),
        ],
        edges(
          'start>each',
          'each.each>route',
          'route.yes>a',
          'route>b',
          'a>first',
          'b>first',
          'first>book',
          'book>each',
        ),
      ),
      version: 2,
    });
    assert.deepEqual(
      [exclusiveLoop.status, visited],
      ['completed', ['start', 'a', 'book', 'b', 'book', 'a', 'book', 'b', 'book']],
    );
  });

  test('[flow-t313] a half-filled Merge on a branch a later Merge any stopped does not fail the run', async () => {
    const run = await flowEngine.start(
      flow(
        [
          note('start'),
          note('stock'),
          node('bank', 'Delay', { delayMs: 3_600_000 }),
          node('both', 'Merge'),
          note('card-1'),
          note('card-2'),
          node('first', 'Merge', { mode: 'any' }),
          note('pack'),
        ],
        edges(
          'start>stock',
          'start>bank',
          'start>card-1',
          'card-1>card-2',
          'stock>both',
          'bank>both',
          'both>first',
          'card-2>first',
          'first>pack',
        ),
      ),
    );
    assert.deepEqual([run.status, count('pack')], ['completed', 1]);
  });

  test('[flow-t314] a run kept by an earlier version, its arrivals by node only, goes on where it was', async () => {
    const blueprint = flow(
      [
        note('start'),
        note('stock'),
        node('paid', 'Wait', { signal: 'paid', key: 'o-2' }),
        node('join', 'Merge'),
        note('pack'),
      ],
      edges('start>stock', 'start>paid', 'stock>join', 'paid>join', 'join>pack'),
    );
    const waiting = await flowEngine.start(blueprint);
    const old: FlowRun = {
      ...waiting,
      states: { join: { arrived: ['stock'], isDone: false } },
    };
    await runs.update(old);
    await flowEngine.signal('paid', 'o-2');
    const run = await flowEngine.find(waiting.id);
    assert.deepEqual([run?.status, count('pack')], ['completed', 1]);
    assert.deepEqual(run?.outputs['join'], { arrived: ['stock', 'paid'] });
  });
});
