import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import { defineNamespace, logger, ServiceUnavailableError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  flowConnectors,
  flowEngine,
  flowRunStores,
  FlowTriggerHost,
  type RunStore,
  type StartOptions,
} from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

// The till of Velo charges an order; its broker loses a message now and then, and its caller and
// the webhook of the shop send the same order again.
const FQN = defineNamespace('velo.till');
const charged: string[] = [];
type Emit = (output: unknown, options?: { readonly key?: string }) => Promise<void>;
let emit: Emit | undefined;
let runs: RunStore;

const blueprint: BlueprintJson = {
  fqn: 'velo.till.Charge',
  version: 1,
  nodes: [{ id: 'charge', connector: 'velo.till.Charge@1', inputs: { order: '{{$input.id}}' } }],
  edges: [],
};
const hooked: BlueprintJson = {
  fqn: 'velo.till.OnOrder',
  version: 1,
  nodes: [
    { id: 'hook', connector: 'velo.till.Hook@1', inputs: {} },
    { id: 'charge', connector: 'velo.till.Charge@1', inputs: { order: '{{$input.id}}' } },
  ],
  edges: [{ id: 'e1', source: 'hook', sourcePort: 'default', target: 'charge' }],
};
const all = () => runs.findStale('9999');
const withId = (id: string): StartOptions => ({ id, input: { id } });
const attachHook = (secrets: string[] = []): void => {
  flowConnectors.attach({
    fqn: FQN.of('Hook'),
    version: 1,
    kind: 'trigger',
    sideEffects: false,
    secrets,
    listen: (ctx) => {
      emit = ctx.emit;
      return Promise.resolve(() => Promise.resolve());
    },
  });
};

beforeEach(() => {
  runs = flowRunStores.attachMemory();
  flowConnectors.attach({
    fqn: FQN.of('Charge'),
    version: 1,
    kind: 'action',
    sideEffects: true,
    execute: ({ input }) => {
      charged.push((input as { order: string }).order);
      return {};
    },
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  charged.length = 0;
  emit = undefined;
});

describe('one run per order', () => {
  test('[flow-t343] a push the queue refuses fails no start: the run is kept and handed again by the next recovery round', async () => {
    const pushed: string[] = [];
    let isDown = true;
    flowEngine.use({
      queue: {
        push: (id) => {
          if (isDown) {
            return Promise.reject(new ServiceUnavailableError('no broker'));
          }
          pushed.push(id);
          return Promise.resolve();
        },
      },
    });
    const lines = logger.$testCapture();
    const run = await flowEngine.start(blueprint, { input: { id: 'o1' } }).catch(() => undefined);
    assert.equal(run?.status, 'running');
    assert.ok(lines.some((l) => l.message.includes('not handed to the queue')));
    isDown = false;
    // At once, not only after handOffMs.
    assert.equal(await flowEngine.recover(), 1);
    assert.deepEqual(pushed, [run.id]);
    await flowEngine.drive(run.id);
    assert.deepEqual(charged, ['o1']);
  });

  test('[flow-t344] a start with an id used before answers that run and starts nothing', async () => {
    const first = await flowEngine.start(blueprint, withId('o2'));
    const again = await flowEngine.start({ ...blueprint, version: 2 }, withId('o2'));
    assert.deepEqual(
      [first.id, again.id, again.flow, charged],
      ['o2', 'o2', 'velo.till.Charge@1', ['o2']],
    );
    const both = await Promise.all([1, 2].map(() => flowEngine.start(blueprint, withId('o3'))));
    assert.deepEqual(
      [both.map((r) => r.id), charged],
      [
        ['o3', 'o3'],
        ['o2', 'o3'],
      ],
    );
  });

  test('[flow-t345] an id of a run of another flow is a developer error', async () => {
    await flowEngine.start(blueprint, withId('o4'));
    const other = { ...blueprint, fqn: 'velo.till.Refund' };
    const e = await testTool.rejectionOf(flowEngine.start(other, withId('o4')));
    assert.equal((e as DeveloperError).code, 'leyyo.flow.engine.id-taken');
    assert.deepEqual(charged, ['o4']);
  });

  test('[flow-t346] an event emitted twice with its key starts one run; without a key each emit starts one', async () => {
    attachHook();
    await flowEngine.activate(hooked);
    const lifecycle = testTool.lifecycle([FlowTriggerHost]);
    await lifecycle.start();
    try {
      await emit?.({ id: 'o5' }, { key: 'event-5' });
      await emit?.({ id: 'o5' }, { key: 'event-5' });
      assert.deepEqual(charged, ['o5']);
      await emit?.({ id: 'o6' }, { key: 'event-6' });
      await emit?.({ id: 'o6' });
      await emit?.({ id: 'o6' });
      assert.deepEqual(charged, ['o5', 'o6', 'o6', 'o6']);
    } finally {
      await lifecycle.stop();
    }
  });

  test('[flow-t347] a trigger whose secret the application lacks never listens: logged at the start, thrown by activate', async () => {
    attachHook(['webhook-key']);
    await flowEngine.activate(hooked);
    const lines = logger.$testCapture();
    const lifecycle = testTool.lifecycle([FlowTriggerHost]);
    await lifecycle.start();
    try {
      assert.equal(emit, undefined);
      assert.ok(lines.some((l) => l.level === 'error' && l.message.includes('does not listen')));
      const e = await testTool.rejectionOf(flowEngine.activate(hooked));
      assert.equal((e as DeveloperError).code, 'leyyo.flow.engine.missing-secret');
      flowEngine.use({ secrets: () => 's3cret' });
      await flowEngine.activate(hooked);
      await (emit as Emit | undefined)?.({ id: 'o7' });
      assert.deepEqual(charged, ['o7']);
    } finally {
      await lifecycle.stop();
    }
  });
});

describe('an output that cannot be kept', () => {
  /** Runs a step with the output; answers the run, or the error of the start. */
  const runWith = async (output: unknown, more: Partial<BlueprintJson> = {}) => {
    let calls = 0;
    flowConnectors.attach({
      fqn: FQN.of('Count'),
      version: 1,
      kind: 'action',
      sideEffects: true,
      execute: () => {
        calls++;
        return { output };
      },
    });
    const count = { id: 'count', connector: 'velo.till.Count@1', inputs: {} };
    const run = await flowEngine
      .start({ fqn: 'velo.till.Count', version: 1, nodes: [count], edges: [], ...more })
      .catch(() => undefined);
    return { run, calls };
  };

  test('[flow-t348] a step whose output is no JSON fails its run with StepOutputError; it is not run again', async () => {
    const { run, calls } = await runWith({ total: 3n });
    assert.deepEqual(
      [run?.status, run?.error?.name, run?.error?.node, calls],
      ['failed', 'leyyo.flow.engine.StepOutputError', 'count', 1],
    );
    assert.equal((await all()).length, 0);
  });

  test('[flow-t349] an output the store refuses is written again, then leaves by error; the step runs once', async () => {
    const update = runs.update.bind(runs);
    let refused = 0;
    runs.update = (run) => {
      if (JSON.stringify(run).includes('u0000')) {
        refused++;
        return Promise.reject(new ServiceUnavailableError('invalid byte sequence'));
      }
      return update(run);
    };
    const { run, calls } = await runWith('total\u0000', {
      nodes: [
        { id: 'count', connector: 'velo.till.Count@1', inputs: {} },
        {
          id: 'charge',
          connector: 'velo.till.Charge@1',
          inputs: { order: '{{count.error.name}}' },
        },
      ],
      edges: [{ id: 'e1', source: 'count', sourcePort: 'error', target: 'charge' }],
    });
    assert.deepEqual(
      [run?.status, charged, calls, refused > 1],
      ['completed', ['leyyo.flow.engine.StepOutputError'], 1, true],
    );
  });

  test('[flow-t350] a wait whose timer could not be set is written, and the recovery ends it in time', async () => {
    flowEngine.use({
      delayer: { schedule: () => Promise.reject(new ServiceUnavailableError('no scheduler')) },
    });
    const pause = {
      id: 'pause',
      connector: 'leyyo.flow.engine.Delay@1',
      inputs: { delayMs: 60_000 },
    };
    const wait = { fqn: 'velo.till.Pause', version: 1, nodes: [pause], edges: [] };
    const run = await flowEngine.start(wait, withId('p1')).catch(() => undefined);
    assert.equal(run?.status, 'waiting');
    assert.equal(await flowEngine.recover(), 0);
    assert.equal(await flowEngine.recover(new Date(Date.now() + 61_000)), 1);
    assert.equal((await flowEngine.find('p1'))?.status, 'completed');
  });
});
