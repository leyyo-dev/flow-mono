import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, ServiceUnavailableError } from '@leyyo/core';
import { flowConnectors, flowEngine, flowRunStores, type RunStore } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

// The paint shop of Velo dries a frame longer than the lease of its run.
const FQN = defineNamespace('velo.paint');
const trace: string[] = [];
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let runs: RunStore;
let dry: (signal: AbortSignal) => Promise<unknown>;

const flowOf = (connector: string, inputs: Record<string, unknown> = {}): BlueprintJson => ({
  fqn: `velo.paint.Run${connector.replace(/\W/g, '')}`,
  version: 1,
  nodes: [{ id: 'dry', connector, inputs }],
  edges: [],
});
const attach = (name: string, defaults: object): void => {
  flowConnectors.attach({
    fqn: FQN.of(name),
    version: 1,
    kind: 'action',
    sideEffects: true,
    defaults,
    execute: async ({ signal }) => {
      trace.push('dry');
      await dry(signal);
      trace.push('dry.');
      return {};
    },
  });
};

beforeEach(() => {
  runs = flowRunStores.attachMemory();
  attach('Dry', { timeoutMs: 5000 });
  attach('Tries', { timeoutMs: 30, retry: { times: 1, delayMs: 1 } });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  trace.length = 0;
});

describe('steps longer than their lease', () => {
  test('[flow-t351] one error of the store at a beat keeps the lease: the next beat renews it', async () => {
    flowEngine.configure({ leaseMs: 90 });
    const update = runs.update.bind(runs);
    const stale: number[] = [];
    let isBroken = false;
    dry = async () => {
      for (let index = 0; index < 6; index++) {
        await pause(50);
        stale.push((await runs.findStale(new Date().toISOString())).length);
      }
    };
    runs.update = (run) => {
      if (!isBroken && trace.length === 1) {
        isBroken = true;
        return Promise.reject(new ServiceUnavailableError('ECONNRESET'));
      }
      return update(run);
    };
    const run = await flowEngine.start(flowOf('velo.paint.Dry@1'));
    assert.deepEqual([stale, isBroken, run.status], [[0, 0, 0, 0, 0, 0], true, 'completed']);
  });

  test('[flow-t352] a beat whose answer was lost is found written; the step is kept', async () => {
    flowEngine.configure({ leaseMs: 90 });
    const update = runs.update.bind(runs);
    let isLost = false;
    dry = () => pause(200);
    runs.update = async (run) => {
      const written = await update(run);
      if (!isLost && trace.length === 1) {
        isLost = true;
        throw new ServiceUnavailableError('ECONNRESET');
      }
      return written;
    };
    const run = await flowEngine.start(flowOf('velo.paint.Dry@1'));
    assert.deepEqual([isLost, run.status, run.steps], [true, 'completed', 1]);
  });

  test('[flow-t353] a driver that lost its run tells its running step to stop', async () => {
    flowEngine.configure({ leaseMs: 60 });
    let isAborted = false;
    dry = async (signal) => {
      const [run] = await runs.findStale('9999');
      assert.ok(run !== undefined);
      await runs.update({ ...run, owner: 'other-pod' });
      await pause(80);
      isAborted = signal.aborted;
    };
    const run = await flowEngine.start(flowOf('velo.paint.Dry@1'));
    assert.deepEqual([isAborted, run.owner], [true, 'other-pod']);
  });

  test('[flow-t354] a try past its time is waited for, so the next one never overlaps it', async () => {
    let tries = 0;
    dry = () => (++tries === 1 ? pause(90) : Promise.resolve());
    const run = await flowEngine.start(flowOf('velo.paint.Tries@1'));
    assert.deepEqual([run.status, trace], ['completed', ['dry', 'dry.', 'dry', 'dry.']]);
  });

  test('[flow-t355] a caller keeps its lease while the flow it calls runs in its place', async () => {
    flowEngine.configure({ leaseMs: 60 });
    const callee = flowOf('velo.paint.Dry@1');
    await flowEngine.activate(callee);
    const stale: number[] = [];
    dry = async () => {
      for (let index = 0; index < 4; index++) {
        await pause(40);
        stale.push((await runs.findStale(new Date().toISOString())).length);
      }
    };
    const run = await flowEngine.start(
      flowOf('leyyo.flow.engine.FlowCall@1', { flow: `${callee.fqn}@1` }),
    );
    assert.deepEqual([stale, run.status], [[0, 0, 0, 0], 'completed']);
  });

  test('[flow-t409] a signal and a counted run that come while the write of a step keeps failing are kept', async () => {
    dry = () => Promise.resolve();
    const blueprint: BlueprintJson = {
      fqn: 'velo.paint.DryAndPay',
      version: 1,
      nodes: [
        {
          id: 'paid',
          connector: 'leyyo.flow.engine.Wait@1',
          inputs: { signal: 'velo.paid', key: 'f1' },
        },
        { id: 'dry', connector: 'velo.paint.Dry@1', inputs: {} },
      ],
      edges: [],
    };
    const update = runs.update.bind(runs);
    let failures = 0;
    runs.update = async (run) => {
      if ('dry' in run.outputs && failures < 4) {
        failures++;
        if (failures === 1) {
          await flowEngine.signal('velo.paid', 'f1', { iban: 'x' });
          // A run called below this one is counted on it.
          const stored = await runs.find(run.id);
          assert.ok(stored !== undefined);
          await update({ ...stored, called: 3 });
        }
        throw new ServiceUnavailableError('ECONNRESET');
      }
      return update(run);
    };
    const run = await flowEngine.start(blueprint);
    assert.deepEqual(
      [failures, run.status, run.called, run.outputs['paid']],
      [4, 'completed', 3, { iban: 'x' }],
    );
  });
});
