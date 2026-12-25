import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace } from '@leyyo/core';
import { flowConnectors, flowEngine } from '@leyyo/flow-engine';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';

// The workshop of Velo checks the parts of an order one by one, tries a supplier until one has
// the part, and takes the first answer of two couriers.
const FQN = defineNamespace('velo.workshop');
const visited: string[] = [];
let tries = 0;

const node = (id: string, connector: string, inputs: Record<string, unknown> = {}): NodeJson => ({
  id,
  connector,
  inputs,
});
const note = (id: string, text: string = id): NodeJson =>
  node(id, 'velo.workshop.Note@1', { text });
const edge = (source: string, sourcePort: string, target: string): EdgeJson => ({
  id: `${source}-${sourcePort}-${target}`,
  source,
  sourcePort,
  target,
});
const flow = (nodes: NodeJson[], edges: EdgeJson[]): BlueprintJson => ({
  fqn: 'velo.workshop.Parts',
  version: 1,
  nodes,
  edges,
});

beforeEach(() => {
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
    fqn: FQN.of('AskSupplier'),
    version: 1,
    kind: 'action',
    sideEffects: true,
    execute: () => {
      tries++;
      visited.push(`ask ${String(tries)}`);
      return { output: { hasPart: tries >= 3 } };
    },
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
  tries = 0;
});

describe('loops', () => {
  test('[flow-t106] Foreach runs its body for every item, one after the other, then leaves by done', async () => {
    const run = await flowEngine.start(
      flow(
        [
          note('start'),
          node('parts', 'leyyo.flow.engine.Foreach@1', { items: '{{$input.parts}}' }),
          note('check', 'check {{parts.item}} #{{parts.index}}'),
          note('pack'),
        ],
        [
          edge('start', 'default', 'parts'),
          edge('parts', 'each', 'check'),
          edge('check', 'default', 'parts'),
          edge('parts', 'done', 'pack'),
        ],
      ),
      { input: { parts: ['chain', 'brake', 'tyre'] } },
    );
    assert.deepEqual(
      [run.status, visited],
      ['completed', ['start', 'check chain #0', 'check brake #1', 'check tyre #2', 'pack']],
    );
    assert.deepEqual(run.outputs['parts'], { count: 3 });
  });

  test('[flow-t107] While loops while its conditions hold, and leaves by limit past maxIterations', async () => {
    const blueprint = (max: number) =>
      flow(
        [
          note('start'),
          node('until-found', 'leyyo.flow.engine.While@1', {
            all: [{ value: '{{ask.hasPart}}', op: 'not-true' }],
            maxIterations: max,
          }),
          node('ask', 'velo.workshop.AskSupplier@1'),
          note('order'),
          note('give-up'),
        ],
        [
          edge('start', 'default', 'until-found'),
          edge('until-found', 'loop', 'ask'),
          edge('ask', 'default', 'until-found'),
          edge('until-found', 'done', 'order'),
          edge('until-found', 'limit', 'give-up'),
        ],
      );
    await flowEngine.start(blueprint(5));
    assert.deepEqual(visited, ['start', 'ask 1', 'ask 2', 'ask 3', 'order']);
    visited.length = 0;
    tries = 0;
    await flowEngine.start({ ...blueprint(2), version: 2 });
    assert.deepEqual(visited, ['start', 'ask 1', 'ask 2', 'give-up']);
  });

  test('[flow-t108] Merge any stops the late branches, also one that waits', async () => {
    const run = await flowEngine.start(
      flow(
        [
          note('start'),
          node('slow-courier', 'leyyo.flow.engine.Delay@1', { delayMs: 3_600_000 }),
          note('fast-courier'),
          node('first', 'leyyo.flow.engine.Merge@1', { mode: 'any' }),
          note('book'),
        ],
        [
          edge('start', 'default', 'slow-courier'),
          edge('start', 'default', 'fast-courier'),
          edge('slow-courier', 'default', 'first'),
          edge('fast-courier', 'default', 'first'),
          edge('first', 'default', 'book'),
        ],
      ),
    );
    assert.deepEqual(
      [run.status, visited, run.waits],
      ['completed', ['start', 'fast-courier', 'book'], []],
    );
  });

  /** Goes through the lists of `$input.lists`; leaves the inner loop at an item of `$input.stop`. */
  const nested = (inner: NodeJson, body: string): BlueprintJson =>
    flow(
      [
        note('start'),
        node('lists', 'leyyo.flow.engine.Foreach@1', { items: '{{$input.lists}}' }),
        inner,
        note('look', body),
        {
          ...node('found', 'leyyo.flow.engine.If@1', {
            branches: [{ port: 'stop', all: [{ value: '{{$input.isFound}}', op: 'true' }] }],
          }),
          ports: [{ name: 'stop', kind: 'neutral' }],
        },
      ],
      [
        edge('start', 'default', 'lists'),
        edge('lists', 'each', 'inner'),
        edge('inner', inner.connector.includes('While') ? 'loop' : 'each', 'look'),
        edge('look', 'default', 'found'),
        edge('found', 'stop', 'lists'),
        edge('found', 'default', 'inner'),
        edge('inner', 'done', 'lists'),
        ...(inner.connector.includes('While') ? [edge('inner', 'limit', 'lists')] : []),
      ],
    );

  test('[flow-t356] a Foreach left early starts with its new list when the flow comes back to it', async () => {
    const inner = node('inner', 'leyyo.flow.engine.Foreach@1', { items: '{{lists.item}}' });
    const blueprint = nested(inner, '{{inner.item}}#{{inner.index}}');
    const lists = [
      ['a1', 'a2'],
      ['b1', 'b2'],
    ];
    const found = await flowEngine.start(blueprint, { input: { lists, isFound: true } });
    assert.deepEqual([found.status, visited], ['completed', ['start', 'a1#0', 'b1#0']]);
    visited.length = 0;
    await flowEngine.start(blueprint, { input: { lists, isFound: false } });
    assert.deepEqual(visited, ['start', 'a1#0', 'a2#1', 'b1#0', 'b2#1']);
  });

  test('[flow-t357] a While left early counts its loops from the start when the flow comes back to it', async () => {
    const inner = node('inner', 'leyyo.flow.engine.While@1', {
      all: [{ value: 1, op: 'eq', values: [1] }],
      maxIterations: 2,
    });
    await flowEngine.start(nested(inner, '{{lists.item}}/{{inner.iteration}}'), {
      input: { lists: ['a', 'b', 'c'], isFound: true },
    });
    assert.deepEqual(visited, ['start', 'a/1', 'b/1', 'c/1']);
  });

  test('[flow-t358] a body that comes back by a node reached from outside too goes on with its round', async () => {
    const run = await flowEngine.start(
      flow(
        [
          note('start'),
          {
            ...node('way', 'leyyo.flow.engine.If@1', {
              branches: [{ port: 'direct', all: [{ value: '{{$input.isDirect}}', op: 'true' }] }],
            }),
            ports: [{ name: 'direct', kind: 'neutral' }],
          },
          node('parts', 'leyyo.flow.engine.Foreach@1', { items: ['chain', 'brake'] }),
          note('shared', 'part {{parts.index}}'),
          note('pack'),
        ],
        [
          edge('start', 'default', 'way'),
          edge('way', 'direct', 'shared'),
          edge('way', 'default', 'parts'),
          edge('parts', 'each', 'shared'),
          edge('shared', 'default', 'parts'),
          edge('parts', 'done', 'pack'),
        ],
      ),
    );
    assert.deepEqual([run.status, visited], ['completed', ['start', 'part 0', 'part 1', 'pack']]);
  });

  test('[flow-t359] in a loop, an arrival of an earlier round at Merge any never begins the next one', async () => {
    // The second courier of the first parcel answers while the second parcel is under way.
    const wait = (id: string, signal: string): NodeJson =>
      node(id, 'leyyo.flow.engine.Wait@1', { signal, key: '{{parcels.item}}' });
    const blueprint = flow(
      [
        note('start'),
        node('parcels', 'leyyo.flow.engine.Foreach@1', { items: ['p1', 'p2'] }),
        wait('ada', 'ada'),
        wait('bo', 'bo'),
        node('first', 'leyyo.flow.engine.Merge@1', { mode: 'any' }),
        note('won', 'won {{parcels.item}}'),
        wait('book', 'booked'),
      ],
      [
        edge('start', 'default', 'parcels'),
        edge('parcels', 'each', 'ada'),
        edge('parcels', 'each', 'bo'),
        edge('ada', 'default', 'first'),
        edge('bo', 'default', 'first'),
        edge('first', 'default', 'won'),
        edge('won', 'default', 'book'),
        edge('book', 'default', 'parcels'),
      ],
    );
    const run = await flowEngine.start(blueprint);
    await flowEngine.signal('ada', 'p1');
    await flowEngine.signal('booked', 'p1');
    // Bo wins the second parcel, though his answer for the first one is still owed.
    await flowEngine.signal('bo', 'p2');
    assert.deepEqual(visited, ['start', 'won p1', 'won p2']);
    await flowEngine.signal('bo', 'p1');
    await flowEngine.signal('ada', 'p2');
    await flowEngine.signal('booked', 'p2');
    assert.deepEqual(visited, ['start', 'won p1', 'won p2']);
    assert.equal((await flowEngine.find(run.id))?.status, 'completed');
  });
});
