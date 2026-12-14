import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  defineNamespace,
  Injectable,
  OnVerify,
  ValidationError,
  type DeveloperError,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { flowConnectors, flowEngine, FlowTriggerHost } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

// The shop starts a flow for every order its webhook receives.
const FQN = defineNamespace('velo.shop');
const visited: string[] = [];
let emit: ((output: unknown) => Promise<void>) | undefined;
let stops = 0;
/** The emitter the trigger got, read through a call so an assertion does not narrow it. */
const emitter = (): typeof emit => emit;

const blueprint: BlueprintJson = {
  fqn: 'velo.shop.OnOrder',
  version: 1,
  nodes: [
    { id: 'hook', connector: 'velo.shop.OrderHook@1', inputs: {} },
    { id: 'note', connector: 'velo.shop.Note@1', inputs: { text: '{{hook.orderId}}' } },
  ],
  edges: [{ id: 'e1', source: 'hook', sourcePort: 'default', target: 'note' }],
};

beforeEach(() => {
  flowConnectors.attach({
    fqn: FQN.of('OrderHook'),
    version: 1,
    kind: 'trigger',
    sideEffects: false,
    listen: (ctx) => {
      emit = ctx.emit;
      return Promise.resolve(() => {
        stops++;
        return Promise.resolve();
      });
    },
  });
  flowConnectors.attach({
    fqn: FQN.of('Note'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    input: {
      type: 'object',
      required: ['text'],
      properties: { text: { type: 'string', minLength: 2 } },
    },
    output: { type: 'object', properties: { ok: { type: 'boolean' } } },
    execute: ({ input }) => {
      visited.push((input as { text: string }).text);
      return { output: { ok: (input as { text: string }).text !== 'bad-output' ? true : 'yes' } };
    },
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  visited.length = 0;
  emit = undefined;
  stops = 0;
});

describe('triggers and JSON Schemas', () => {
  test('[flow-t126] an activated flow listens from the serve stage; each emit starts a run', async () => {
    await flowEngine.activate(blueprint);
    assert.ok(emit === undefined);
    const lifecycle = testTool.lifecycle([FlowTriggerHost] as never[]);
    await lifecycle.start();
    await emitter()?.({ orderId: 'o-31' });
    await emitter()?.({ orderId: 'o-32' });
    await lifecycle.stop();
    assert.deepEqual([visited, stops], [['o-31', 'o-32'], 1]);
  });

  test('[flow-t283] a start that fails its checks never listens: the triggers start in @OnServe', async () => {
    await flowEngine.activate(blueprint);

    @Injectable()
    class Refused {
      @OnVerify()
      check(): void {
        throw new Error('injected verify failure');
      }
    }

    await assert.rejects(testTool.lifecycle([FlowTriggerHost, Refused] as never[]).start());
    assert.ok(emit === undefined);
  });

  test('[flow-t127] deactivate stops the triggers of a flow at once', async () => {
    const lifecycle = testTool.lifecycle([FlowTriggerHost] as never[]);
    await lifecycle.start();
    await flowEngine.activate(blueprint);
    assert.ok(emit !== undefined);
    await flowEngine.deactivate('velo.shop.OnOrder@1');
    assert.equal(stops, 1);
    await lifecycle.stop();
    assert.equal(stops, 1);
  });

  test('[flow-t128] JSON Schemas given by hand check the input and the output with Ajv', async () => {
    const input = await testTool.rejectionOf(
      flowConnectors.execute('velo.shop.Note@1', { input: { text: 'x' }, stepKey: 's1' }),
    );
    assert.ok(input instanceof ValidationError);
    assert.deepEqual(visited, []);
    const output = await testTool.rejectionOf(
      flowConnectors.execute('velo.shop.Note@1', { input: { text: 'bad-output' }, stepKey: 's2' }),
    );
    assert.equal((output as DeveloperError).code, 'leyyo.flow.engine.invalid-output');
  });
});
