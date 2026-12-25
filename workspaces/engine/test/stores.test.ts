import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, type DeveloperError, config, developerWarnings } from '@leyyo/core';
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
      findDue: (now) => memory.findDue(now),
      keepSignal: (signal) => memory.keepSignal(signal),
      findSignal: (id) => memory.findSignal(id),
      dropSignal: (id) => memory.dropSignal(id),
      dropSignals: (before) => memory.dropSignals(before),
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

  test('[flow-t295] an empty reason of the option never hides the variable: the memory store runs and is logged once with the reason of the variable', async () => {
    inProduction();
    config.load({
      sources: [testTool.source({ FLOW_TASKS_MEMORY_REASON: 'a preview deploy' })],
    });
    onTestFinished(() => {
      config.$testReset();
    });
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
    });
    flowTaskStores.attachMemory('main', { memory: { reason: ' ' } });
    await start();
    assert.deepEqual(
      warned.mock.calls
        .filter((c) => c[0] === 'leyyo.flow.engine.memory.exception')
        .map((c) => c[2]?.['reason']),
      ['a preview deploy'],
    );
  });

  test('[flow-t296] in a process that never starts FlowEngineHost the first call checks the memory main: refused without a reason and nothing kept, logged once with one', async () => {
    inProduction();
    attachShip();
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
      config.$testReset();
    });
    const logged = (): (Record<string, unknown> | undefined)[] =>
      warned.mock.calls
        .filter((c) => c[0] === 'leyyo.flow.engine.memory.exception')
        .map((c) => c[2]);
    const early = flowTaskStores.attachMemory();
    // Before the config stage the variable cannot be read: nothing is decided yet.
    assert.equal(flowTaskStores.get(), early);
    config.load({ sources: [testTool.source({})] });
    for (let attempt = 0; attempt < 2; attempt++) {
      // An attached memory main, and one the call would make: both fail the call.
      assert.equal(
        codeOf(() => flowTaskStores.get()),
        'leyyo.flow.engine.memory-refused',
      );
      assert.equal(
        await testTool.rejectionCodeOf(flowEngine.start(shipping)),
        'leyyo.flow.engine.memory-refused',
      );
    }
    assert.deepEqual(
      [flowRunStores.isConfigured, flowBlueprintStores.isConfigured],
      [false, false],
      'a refused store is not kept',
    );
    assert.deepEqual(logged(), []);

    const runs = flowRunStores.attachMemory('main', { memory: { reason: 'one pod' } });
    flowBlueprintStores.attachMemory('main', { memory: { reason: 'one pod' } });
    const first = await flowEngine.start(shipping);
    await flowEngine.start(shipping);
    assert.equal((await runs.find(first.id))?.status, 'completed');
    assert.deepEqual(
      logged().map((i) => [i?.['kind'], i?.['reason']]),
      [
        ['blueprints', 'one pod'],
        ['runs', 'one pod'],
      ],
    );
    assert.match(String(logged()[0]?.['hint']), /taken as given and cannot be checked/);
  });

  test('[flow-t279] a memory table store keeps a version as it was saved first', async () => {
    const tables = flowTableStores.attachMemory();
    await tables.save('velo.tax.Rates@2', { DE: 0.19 });
    await tables.save('velo.tax.Rates@2', { DE: 0.21 });
    assert.deepEqual(await flowTableStores.get().find('velo.tax.Rates@2'), { DE: 0.19 });
    assert.equal(await flowTableStores.get().find('velo.tax.Rates@3'), undefined);
  });
});
