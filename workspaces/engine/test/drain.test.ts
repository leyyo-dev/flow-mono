import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, logger } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  flowConnectors,
  flowEngine,
  FlowEngineHost,
  flowRunStores,
  type RunStore,
} from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

// The warehouse of Velo is deployed while a label is being printed: the pod that stops ends the
// step it runs and leaves the rest of the run to the next pod.
const FQN = defineNamespace('velo.warehouse');
const visited: string[] = [];
let runs: RunStore;
let gate: PromiseWithResolvers<undefined>;

const blueprint: BlueprintJson = {
  fqn: 'velo.warehouse.Label',
  version: 1,
  nodes: ['pick', 'print', 'ship'].map((id) => ({
    id,
    connector: `velo.warehouse.${id === 'print' ? 'Print' : 'Note'}@1`,
    inputs: { text: id },
  })),
  edges: [
    { id: 'e1', source: 'pick', sourcePort: 'default', target: 'print' },
    { id: 'e2', source: 'print', sourcePort: 'default', target: 'ship' },
  ],
};
const drain = (timeoutMs: number) => ({
  stage: 'drain' as const,
  signal: new AbortController().signal,
  timeoutMs,
});
const stored = async () => {
  const [run] = await runs.findStale('9999');
  assert.ok(run !== undefined);
  return run;
};

beforeEach(() => {
  runs = flowRunStores.attachMemory();
  gate = Promise.withResolvers<undefined>();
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
    fqn: FQN.of('Print'),
    version: 1,
    kind: 'action',
    sideEffects: true,
    execute: async () => {
      visited.push('print');
      await gate.promise;
      visited.push('printed');
      return {};
    },
  });
});

afterEach(() => {
  gate.resolve(undefined);
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
});

describe('a run while the application stops', () => {
  test('[flow-t315] the stop waits for the running step, starts no other and lets the run go; the next pod goes on at once, no take-over counted', async () => {
    const lifecycle = testTool.lifecycle([FlowEngineHost]);
    await lifecycle.start();
    const started = flowEngine.start(blueprint);
    await testTool.until(() => visited.includes('print'));
    let isStopped = false;
    const stopping = lifecycle.stop().then(() => {
      isStopped = true;
    });
    await testTool.flush();
    assert.equal(isStopped, false);
    gate.resolve(undefined);
    await stopping;
    const left = await started;
    assert.deepEqual(
      [left.status, left.owner, left.queue.map((e) => e.node), visited],
      ['running', undefined, ['ship'], ['pick', 'print', 'printed']],
    );
    // The stopped pod takes nothing any more, not even the run it let go.
    assert.equal(await flowEngine.recover(), 0);
    const next = testTool.lifecycle([FlowEngineHost]);
    await next.start();
    try {
      let takeOvers: number | undefined;
      const update = runs.update.bind(runs);
      runs.update = (run) => {
        takeOvers ??= run.takeOvers;
        return update(run);
      };
      assert.equal(await flowEngine.recover(), 1);
      assert.equal(takeOvers, undefined);
      assert.deepEqual(
        [(await flowEngine.find(left.id))?.status, visited],
        ['completed', ['pick', 'print', 'printed', 'ship']],
      );
    } finally {
      await next.stop();
    }
  });

  test('[flow-t316] a step longer than the drain budget keeps its lease, so no pod runs it a second time meanwhile', async () => {
    const lines = logger.$testCapture();
    const host = new FlowEngineHost();
    const started = flowEngine.start(blueprint);
    await testTool.until(() => visited.includes('print'));
    await host.drain(drain(50));
    const held = await stored();
    assert.ok(held.owner !== undefined && (held.leaseUntil ?? '') > new Date().toISOString());
    assert.ok(lines.some((l) => l.message.includes('did not end within the drain budget')));
    gate.resolve(undefined);
    const left = await started;
    assert.deepEqual([left.owner, visited.at(-1)], [undefined, 'printed']);
  });

  test('[flow-t317] with a queue the run let go is handed to it again; a job that reaches the stopping pod leaves the run to the others', async () => {
    const pushed: string[] = [];
    flowEngine.use({
      queue: {
        push: (id) => {
          pushed.push(id);
          return Promise.resolve();
        },
      },
    });
    const run = await flowEngine.start(blueprint);
    const other = await flowEngine.start(blueprint);
    pushed.length = 0;
    const driving = flowEngine.drive(run.id);
    await testTool.until(() => visited.includes('print'));
    const draining = new FlowEngineHost().drain(drain(1000));
    gate.resolve(undefined);
    await draining;
    assert.deepEqual([(await driving)?.owner, pushed], [undefined, [run.id]]);
    // The stopping pod's worker still gets a job: the run is not driven, and not lost either.
    await flowEngine.drive(other.id);
    assert.deepEqual(visited, ['pick', 'print', 'printed']);
    const stale = (await runs.findStale(new Date().toISOString())).map((r) => r.id);
    assert.deepEqual(stale.sort(), [run.id, other.id].sort());
    assert.deepEqual(pushed, [run.id]);
  });

  test('[flow-t318] a run started while the application stops is kept for the next pod with no step run', async () => {
    await new FlowEngineHost().drain(drain(100));
    const run = await flowEngine.start(blueprint);
    assert.deepEqual([run.status, run.owner, run.steps, visited], ['running', undefined, 0, []]);
    assert.equal((await runs.findStale(new Date().toISOString())).length, 1);
  });

  test('[flow-t404] the stop waits for the step of a run whose earlier drive ended meanwhile', async () => {
    const lifecycle = testTool.lifecycle([FlowEngineHost]);
    await lifecycle.start();
    const [picked, print] = blueprint.nodes;
    assert.ok(picked !== undefined && print !== undefined);
    const wait = {
      ...picked,
      connector: 'leyyo.flow.engine.Wait@1',
      inputs: { signal: 'velo.paid', key: 'l1' },
    };
    const written = Promise.withResolvers<undefined>();
    const answer = Promise.withResolvers<undefined>();
    const update = runs.update.bind(runs);
    runs.update = async (run) => {
      const next = await update(run);
      if (run.status === 'waiting') {
        // The signal comes before the start has its answer of the write.
        written.resolve(undefined);
        await answer.promise;
      }
      return next;
    };
    const started = flowEngine.start({ ...blueprint, nodes: [wait, ...blueprint.nodes.slice(1)] });
    await written.promise;
    const signalled = flowEngine.signal('velo.paid', 'l1');
    await testTool.until(() => visited.includes('print'));
    answer.resolve(undefined);
    await started;
    let isStopped = false;
    const stopping = lifecycle.stop().then(() => {
      isStopped = true;
    });
    await testTool.flush();
    const wasStopped = isStopped;
    gate.resolve(undefined);
    await Promise.all([signalled, stopping]);
    assert.equal(wasStopped, false);
  });
});
