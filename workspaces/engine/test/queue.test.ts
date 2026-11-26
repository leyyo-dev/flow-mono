import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace } from '@leyyo/core';
import { flowConnectors, flowEngine, memoryRunStore } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

// The shop's flows run on whichever pod takes their job from the queue.
const FQN = defineNamespace('velo.shop');
const visited: string[] = [];
const pushed: string[] = [];
let runs = memoryRunStore();

const blueprint: BlueprintJson = {
  fqn: 'velo.shop.Queued',
  version: 1,
  nodes: [
    { id: 'a', connector: 'velo.shop.Note@1', inputs: { text: 'a' } },
    { id: 'b', connector: 'velo.shop.Note@1', inputs: { text: 'b' } },
  ],
  edges: [{ id: 'e1', source: 'a', sourcePort: 'default', target: 'b' }],
};

beforeEach(() => {
  runs = memoryRunStore();
  flowEngine.use({
    runs,
    queue: {
      push: (target) => {
        pushed.push(target);
        return Promise.resolve();
      },
    },
  });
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
  pushed.length = 0;
});

describe('a queue of runs', () => {
  test('[flow-t121] start hands the run to the queue; the worker drives it with drive(runId)', async () => {
    const run = await flowEngine.start(blueprint);
    assert.deepEqual(
      [run.status, run.owner, pushed, visited],
      ['running', undefined, [run.id], []],
    );
    const driven = await flowEngine.drive(run.id);
    assert.deepEqual([driven?.status, visited], ['completed', ['a', 'b']]);
    assert.equal((await flowEngine.drive(run.id))?.status, 'completed');
    assert.deepEqual(visited, ['a', 'b']);
  });

  test('[flow-t122] a run another process holds is not driven twice', async () => {
    const run = await flowEngine.start(blueprint);
    await runs.update({
      ...run,
      owner: 'other-pod',
      leaseUntil: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.equal((await flowEngine.drive(run.id))?.owner, 'other-pod');
    assert.deepEqual(visited, []);
  });

  test('[flow-t123] a queued run whose job was lost is handed to the queue again by recover', async () => {
    const run = await flowEngine.start(blueprint);
    pushed.length = 0;
    assert.equal(await flowEngine.recover(new Date(Date.now() + 120_000)), 1);
    assert.deepEqual([pushed, visited], [[run.id], []]);
  });
});
