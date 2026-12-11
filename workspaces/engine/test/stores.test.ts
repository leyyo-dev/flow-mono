import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  FlowEngineHost,
  flowBlueprintStores,
  flowConnectors,
  flowEngine,
  flowRunStores,
  flowTableStores,
  flowTaskStores,
  flowTasks,
  type FlowRun,
  type RunStore,
} from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

// The shop attaches the stores of its flows by name, one registry per kind, as every leyyo area
// attaches its stores (`docs/stores.md` of leyyo/common-mono).
const FQN = defineNamespace('velo.shop');

const shipping: BlueprintJson = {
  fqn: 'velo.shop.Shipping',
  version: 1,
  nodes: [{ id: 'ship', connector: 'velo.shop.Ship@1', inputs: {} }],
  edges: [],
};

const attachShip = (): void => {
  flowConnectors.attach({
    fqn: FQN.of('Ship'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: () => ({}),
  });
};

/** The code of the developer error `work` throws; `undefined` when it throws none. */
const codeOf = (work: () => unknown): string | undefined => {
  try {
    work();
  } catch (e) {
    return (e as DeveloperError).code;
  }
  return undefined;
};

const start = (): Promise<void> => testTool.lifecycle([FlowEngineHost] as never[]).start();

const inProduction = (): void => {
  vi.stubEnv('DEPLOY_ENV', 'production');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
};

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
});

describe('the store registries', () => {
  test('[flow-t275] a store is attached by name, main by default; a taken, an odd or an unknown name is refused', () => {
    const main = flowRunStores.attachMemory();
    const audit = flowRunStores.attachMemory('audit');
    assert.equal(flowRunStores.get(), main);
    assert.equal(flowRunStores.get('main'), main);
    assert.equal(flowRunStores.find('audit'), audit);
    assert.deepEqual(flowRunStores.names, ['main', 'audit']);
    assert.equal(flowRunStores.isConfigured, true);
    assert.equal(
      codeOf(() => flowRunStores.attach('main', main)),
      'leyyo.flow.engine.name-taken',
    );
    assert.equal(
      codeOf(() => flowRunStores.attachMemory('Audit')),
      'leyyo.flow.engine.invalid-name',
    );
    assert.equal(
      codeOf(() => flowRunStores.get('archive')),
      'leyyo.flow.engine.unknown-store',
    );
    assert.equal(flowRunStores.find('archive'), undefined);
    // Every kind keeps its own stores.
    assert.deepEqual(
      [flowBlueprintStores.names, flowTaskStores.names, flowTableStores.names],
      [[], [], []],
    );
  });

  test('[flow-t276] without an attached main the first call makes a memory one in test; the recovery makes none', async () => {
    attachShip();
    assert.equal(await flowEngine.recover(), 0);
    assert.equal(flowRunStores.isConfigured, false);
    const run = await flowEngine.start(shipping);
    assert.equal(run.status, 'completed');
    assert.deepEqual(
      [flowRunStores.names, flowBlueprintStores.names, flowTaskStores.names],
      [['main'], ['main'], []],
    );
    assert.equal(await flowTasks.find('none'), undefined);
    assert.deepEqual(flowTaskStores.names, ['main']);
  });

  test('[flow-t277] the engine runs on the attached main of each kind', async () => {
    attachShip();
    const written: string[] = [];
    const memory = flowRunStores.attachMemory('raw');
    const runs: RunStore = {
      insert: (run: FlowRun) => {
        written.push(run.id);
        return memory.insert(run);
      },
      find: (id) => memory.find(id),
      update: (run) => memory.update(run),
      findWaiting: (signal) => memory.findWaiting(signal),
      findStale: (now) => memory.findStale(now),
    };
    flowRunStores.attach('main', runs);
    const blueprints = flowBlueprintStores.attachMemory();
    const run = await flowEngine.start(shipping);
    assert.deepEqual(written, [run.id]);
    assert.equal((await blueprints.find('velo.shop.Shipping@1'))?.fqn, 'velo.shop.Shipping');
  });

  test('[flow-t278] a memory store outside development and test needs a reason: refused at the start, and a memory main made after the start fails its call', async () => {
    inProduction();
    flowTaskStores.attachMemory();
    assert.equal(await testTool.rejectionCodeOf(start()), 'leyyo.flow.engine.memory-refused');
    flowEngine.$testReset();
    flowTaskStores.attachMemory('main', { memory: { reason: 'a demo deploy' } });
    await start();
    flowEngine.$testReset();
    await start();
    assert.equal(
      codeOf(() => flowRunStores.get()),
      'leyyo.flow.engine.memory-refused',
    );
    assert.equal(flowRunStores.isConfigured, false);
    // Another name than main is the application's own choice: attached, never made by a call.
    flowTableStores.attachMemory('archive');
    assert.deepEqual(flowTableStores.names, ['archive']);
  });

  test('[flow-t279] a memory table store keeps a version as it was saved first', async () => {
    const tables = flowTableStores.attachMemory();
    await tables.save('velo.tax.Rates@2', { DE: 0.19 });
    await tables.save('velo.tax.Rates@2', { DE: 0.21 });
    assert.deepEqual(await flowTableStores.get().find('velo.tax.Rates@2'), { DE: 0.19 });
    assert.equal(await flowTableStores.get().find('velo.tax.Rates@3'), undefined);
  });
});
