import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import { defineNamespace, ServiceUnavailableError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  flowConnectors,
  flowEngine,
  flowRunStores,
  type FlowRun,
  type RunStore,
} from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

// The bank of Velo is sometimes faster than the step that asks it: its answer comes while the step
// before the wait still runs.
const FQN = defineNamespace('velo.bank');
const PAID = 'order-paid';
const DAY = 86_400_000;
const visited: string[] = [];
const tenants = new AsyncLocalStorage<Readonly<Record<string, string>>>();
/** What happens while the bank is asked. */
let onAsk: () => Promise<void> = () => Promise.resolve();
let runs: RunStore;

const order: BlueprintJson = {
  fqn: 'velo.bank.Order',
  version: 1,
  nodes: [
    { id: 'ask', connector: 'velo.bank.Ask@1', inputs: {} },
    {
      id: 'paid',
      connector: 'leyyo.flow.engine.Wait@1',
      inputs: { signal: PAID, key: '{{$input.id}}' },
    },
    { id: 'ship', connector: 'velo.bank.Ship@1', inputs: { by: '{{paid.iban}}' } },
  ],
  edges: [
    { id: 'e1', source: 'ask', sourcePort: 'default', target: 'paid' },
    { id: 'e2', source: 'paid', sourcePort: 'default', target: 'ship' },
  ],
};
const start = (id: string): Promise<FlowRun> => flowEngine.start(order, { input: { id } });

beforeEach(() => {
  runs = flowRunStores.attachMemory();
  flowEngine.use({
    delayer: { schedule: () => Promise.resolve() },
    isolation: {
      capture: () => tenants.getStore(),
      runIn: (values, work) => tenants.run(values, work),
    },
  });
  flowConnectors.attach({
    fqn: FQN.of('Ask'),
    version: 1,
    kind: 'action',
    sideEffects: true,
    execute: async () => {
      await onAsk();
      return {};
    },
  });
  flowConnectors.attach({
    fqn: FQN.of('Ship'),
    version: 1,
    kind: 'action',
    sideEffects: true,
    execute: ({ input }) => {
      visited.push((input as { by: string }).by);
      return {};
    },
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
  onAsk = () => Promise.resolve();
});

describe('signals that come before their wait', () => {
  test('[flow-t388] a signal sent while the step before its wait runs is kept for the run, and taken once', async () => {
    let moved: number | undefined;
    onAsk = async () => {
      moved = await flowEngine.signal(PAID, 'o1', { iban: 'early' });
    };
    const run = await start('o1');
    assert.deepEqual([moved, run.status, visited], [0, 'completed', ['early']]);
    onAsk = () => Promise.resolve();
    assert.equal((await start('o1')).status, 'waiting');
    assert.equal(await flowEngine.signal(PAID, 'o1', { iban: 'next' }), 1);
    assert.deepEqual(visited, ['early', 'next']);
  });

  test('[flow-t389] a run whose process died between its wait and the look at the kept signals still takes one', async () => {
    onAsk = async () => {
      await flowEngine.signal(PAID, 'o2', { iban: 'early' });
    };
    const { update } = { update: runs.update.bind(runs) };
    let isDown = false;
    // The wait is written; every write after it fails, as in a process that died.
    runs.update = async (run) => {
      if (isDown) {
        throw new ServiceUnavailableError('ECONNRESET');
      }
      const written = await update(run);
      isDown = written.waits.length > 0;
      return written;
    };
    await testTool.rejectionOf(start('o2'));
    runs.update = update;
    assert.deepEqual(visited, []);
    await flowEngine.recover(new Date(Date.now() + 120_000));
    assert.deepEqual(visited, ['early']);
  });

  test('[flow-t390] a signal from before the run started, or of another tenant, is never taken for it; one of a webhook is', async () => {
    const inShop = <T>(tenant: string, work: () => Promise<T>): Promise<T> =>
      tenants.run({ tenant }, work);
    await flowEngine.signal(PAID, 'o3', { iban: 'of an earlier order' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    onAsk = async () => {
      await inShop('b', () => flowEngine.signal(PAID, 'o3', { iban: 'b' }));
    };
    const run = await inShop('a', () => start('o3'));
    assert.deepEqual([run.status, visited], ['waiting', []]);
    onAsk = async () => {
      await tenants.exit(() => flowEngine.signal(PAID, 'o4', { iban: 'webhook' }));
    };
    assert.equal((await inShop('a', () => start('o4'))).status, 'completed');
    assert.deepEqual(visited, ['webhook']);
  });

  test('[flow-t391] a run that cannot take a signal keeps no other run from it; the caller learns of it', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      ids.push((await start('o5')).id);
    }
    const { update } = { update: runs.update.bind(runs) };
    runs.update = (run) =>
      run.id === ids[1] ? Promise.reject(new ServiceUnavailableError('ECONNRESET')) : update(run);
    const error = await testTool.rejectionOf(flowEngine.signal(PAID, 'o5', { iban: 'x' }));
    assert.ok(error instanceof ServiceUnavailableError);
    assert.equal(visited.length, 3);
    // Sent again, it reaches the one that is left.
    runs.update = update;
    assert.equal(await flowEngine.signal(PAID, 'o5', { iban: 'x' }), 1);
    assert.equal(visited.length, 4);
  });

  test('[flow-t392] a kept signal no run takes is dropped after signalKeepMs; with 0 none is kept', async () => {
    onAsk = async () => {
      await flowEngine.signal(PAID, 'o6', { iban: 'early' });
      await flowEngine.recover(new Date(Date.now() + 8 * DAY));
    };
    assert.equal((await start('o6')).status, 'waiting');
    flowEngine.configure({ signalKeepMs: 0 });
    onAsk = async () => {
      await flowEngine.signal(PAID, 'o7', { iban: 'early' });
    };
    assert.equal((await start('o7')).status, 'waiting');
  });
});
