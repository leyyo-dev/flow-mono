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
});
