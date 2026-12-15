import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, defineNamespace, getFqn } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  flowConnectors,
  flowEngine,
  flowRunStores,
  RunTakeOverLimitError,
  StepTimeoutError,
  type ConnectorResult,
  type RunStore,
} from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

// The warehouse of Velo prints labels on a printer whose driver sometimes takes the process down,
// sometimes takes minutes, and sometimes never answers.
const FQN = defineNamespace('velo.warehouse');
const visited: string[] = [];
let runs: RunStore;
/** Why the signal of a hung step was aborted. */
const aborted: unknown[] = [];

const flow = (connector: string): BlueprintJson => ({
  fqn: 'velo.warehouse.PrintLabel',
  version: 1,
  nodes: [
    { id: 'print', connector: `velo.warehouse.${connector}@1`, inputs: {} },
    { id: 'ship', connector: 'velo.warehouse.Note@1', inputs: {} },
  ],
  edges: [{ id: 'e1', source: 'print', sourcePort: 'default', target: 'ship' }],
});

/** The process of the driver dies in the step: its run is left with its lease run out. */
const die = async (runId: string): Promise<void> => {
  const run = await runs.find(runId);
  assert.ok(run !== undefined);
  await runs.update({
    ...run,
    owner: 'dead-pod',
    leaseUntil: new Date(Date.now() - 1000).toISOString(),
  });
};

beforeEach(() => {
  runs = flowRunStores.attachMemory();
  flowConnectors.attach({
    fqn: FQN.of('Note'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: () => {
      visited.push('ship');
      return {};
    },
  });
  flowConnectors.attach({
    fqn: FQN.of('Crash'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: async ({ stepKey }) => {
      visited.push('crash');
      await die(stepKey.split(':')[0] ?? '');
      return {};
    },
  });
  flowConnectors.attach({
    fqn: FQN.of('Slow'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: () => {
      visited.push('slow');
      return new Promise<ConnectorResult<unknown>>((resolve) =>
        setTimeout(() => {
          resolve({});
        }, 5000),
      );
    },
  });
  flowConnectors.attach({
    fqn: FQN.of('Hung'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: ({ signal }) => {
      visited.push('hung');
      signal.addEventListener('abort', () => aborted.push(signal.reason), { once: true });
      return new Promise<ConnectorResult<unknown>>(() => undefined);
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  config.$testReset();
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
  aborted.length = 0;
});

describe('take-overs, leases and step timeouts', () => {
  test('[flow-t229] a step that kills its process is taken over 3 times, then the run fails with RunTakeOverLimitError', async () => {
    const run = await flowEngine.start(flow('Crash'));
    const counts: (number | undefined)[] = [];
    for (let round = 1; round <= 3; round++) {
      assert.equal(await flowEngine.recover(), 1);
      counts.push((await runs.find(run.id))?.takeOvers);
    }
    assert.equal(await flowEngine.recover(), 0);
    const failed = await runs.find(run.id);
    assert.deepEqual(counts, [1, 2, 3]);
    assert.deepEqual(
      [failed?.status, failed?.error?.name, failed?.error?.node, failed?.owner],
      ['failed', getFqn(RunTakeOverLimitError), 'print', undefined],
    );
    assert.deepEqual(visited, ['crash', 'crash', 'crash', 'crash']);
    assert.equal(await flowEngine.recover(), 0);
  });

  test('[flow-t230] a step longer than leaseMs keeps its lease and runs once', async () => {
    vi.useFakeTimers();
    flowEngine.configure({ leaseMs: 1000 });
    const started = flowEngine.start(flow('Slow'));
    await vi.advanceTimersByTimeAsync(3000);
    // Without the heartbeat the lease ran out 2 seconds ago and the run would be taken over.
    assert.equal(await flowEngine.recover(), 0);
    await vi.advanceTimersByTimeAsync(2000);
    const run = await started;
    assert.deepEqual([run.status, run.owner, visited], ['completed', undefined, ['slow', 'ship']]);
  });

  test('[flow-t231] a step that never answers fails with StepTimeoutError after stepTimeoutMs by default', async () => {
    vi.useFakeTimers();
    const started = flowEngine.start(flow('Hung'));
    await vi.advanceTimersByTimeAsync(59_999);
    const [running] = await runs.findStale('9999');
    assert.equal(running?.status, 'running');
    await vi.advanceTimersByTimeAsync(1);
    const run = await started;
    assert.deepEqual(
      [run.status, run.error?.name, run.error?.node, visited],
      ['failed', getFqn(StepTimeoutError), 'print', ['hung']],
    );
  });

  test('[flow-t285] the signal of a step is aborted with StepTimeoutError at its time limit', async () => {
    vi.useFakeTimers();
    const started = flowEngine.start(flow('Hung'));
    await vi.advanceTimersByTimeAsync(59_999);
    assert.equal(aborted.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    await started;
    assert.equal(aborted.length, 1);
    assert.ok(aborted[0] instanceof StepTimeoutError);
  });

  test('[flow-t267] a hung heartbeat releases the driver and its late write cannot replace recovery', async () => {
    vi.useFakeTimers();
    flowEngine.configure({ leaseMs: 1000, stepTimeoutMs: 1500 });
    const resumeRenewal = Promise.withResolvers<undefined>();
    const update = runs.update.bind(runs);
    const writes = vi.spyOn(runs, 'update').mockImplementationOnce(async (run) => {
      await resumeRenewal.promise;
      return update(run);
    });

    try {
      const started = flowEngine.start(flow('Hung'));
      await vi.advanceTimersByTimeAsync(1900);
      const abandoned = await started;
      assert.equal(writes.mock.calls.length, 1);
      assert.equal(abandoned.status, 'running');
      assert.equal(abandoned.steps, 0);

      const recovered = flowEngine.recover();
      await vi.advanceTimersByTimeAsync(0);
      const taken = await runs.find(abandoned.id);
      assert.equal(taken?.takeOvers, 1);
      assert.ok(taken.revision > abandoned.revision);

      resumeRenewal.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      assert.equal((await runs.find(abandoned.id))?.revision, taken.revision);

      await vi.advanceTimersByTimeAsync(1500);
      assert.equal(await recovered, 1);
      const finished = await runs.find(abandoned.id);
      assert.equal(finished?.status, 'failed');
      assert.equal(finished.error?.name, getFqn(StepTimeoutError));
      assert.deepEqual(visited, ['hung', 'hung']);
    } finally {
      resumeRenewal.resolve(undefined);
      writes.mockRestore();
    }
  });

  test('[flow-t233] FLOW_ENGINE_MAX_TAKE_OVERS wins over configure', async () => {
    config.load({ sources: [testTool.source({ FLOW_ENGINE_MAX_TAKE_OVERS: '1' }, 'env')] });
    flowEngine.configure({ maxTakeOvers: 5 });
    const run = await flowEngine.start(flow('Crash'));
    assert.equal(await flowEngine.recover(), 1);
    assert.equal(await flowEngine.recover(), 0);
    assert.deepEqual([(await runs.find(run.id))?.status, visited], ['failed', ['crash', 'crash']]);
  });
});
