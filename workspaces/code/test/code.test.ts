import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { CodeFailedError, CodeLimitError, flowCode } from '@leyyo/flow-code';
import { flowConnectors, flowEngine } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

// A partner of the shop maps its own order format with a few lines of code in the flow.
const mapping: BlueprintJson = {
  fqn: 'velo.partner.Map',
  version: 1,
  nodes: [
    {
      id: 'map',
      connector: 'leyyo.flow.code.Code@1',
      inputs: {
        code: 'return { ref: input.id.toUpperCase(), lines: input.items.length };',
        input: '{{$input}}',
      },
    },
  ],
  edges: [],
};

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
});

describe('code of blueprints', () => {
  test('[flow-t170] code is off until the application switches it on', async () => {
    assert.equal(flowCode.isEnabled, false);
    const off = await testTool.rejectionOf(flowCode.run('return 1;'));
    assert.equal((off as DeveloperError).code, 'leyyo.flow.code.disabled');
    assert.throws(
      () => {
        flowEngine.check(mapping);
      },
      (e: unknown) => String((e as DeveloperError).params['problem']).includes('not attached'),
    );
    assert.equal(flowCode.permission, 'leyyo.flow.code.write');
  });

  test('[flow-t171] the Code node runs the body of a function of its input in a sandbox', async () => {
    flowCode.enable();
    const run = await flowEngine.start(mapping, { input: { id: 'p-7', items: [1, 2] } });
    assert.deepEqual(run.outputs['map'], { value: { ref: 'P-7', lines: 2 } });
    assert.deepEqual(
      await flowCode.run(
        'return [typeof require, typeof process, typeof fetch, typeof setTimeout];',
      ),
      ['undefined', 'undefined', 'undefined', 'undefined'],
    );
    assert.deepEqual(
      [
        await flowCode.run('return function () {};'),
        await flowCode.run('return undefined;'),
        await flowCode.run('return { f: function () {}, list: [function () {}] };'),
      ],
      [null, null, { list: [null] }],
    );
  });

  test('[flow-t172] a loop, a memory hog or a throw stops with an error of its own', async () => {
    flowCode.enable({ timeoutMs: 50, memoryBytes: 4 * 1024 * 1024 });
    const loop = await testTool.rejectionOf(flowCode.run('while (true) {}'));
    assert.deepEqual(
      [loop instanceof CodeLimitError, (loop as CodeLimitError).params['limit']],
      [true, 'time'],
    );
    flowCode.enable({ timeoutMs: 10_000, memoryBytes: 4 * 1024 * 1024 });
    const hog = await testTool.rejectionOf(
      flowCode.run('const a = []; for (let i = 0; ; i++) { a.push("x".repeat(65536) + i); }'),
    );
    assert.equal((hog as CodeLimitError).params['limit'], 'memory');
    const thrown = await testTool.rejectionOf(flowCode.run('throw new TypeError("no id");'));
    assert.ok(thrown instanceof CodeFailedError);
    assert.equal(thrown.params['name'], 'TypeError');
  }, 30_000);

  test('[flow-t180] a value of the run reaches code only as data; a reference in the code is refused', async () => {
    flowCode.enable({ timeoutMs: 1000 });
    const blueprint = (code: string): BlueprintJson => ({
      fqn: 'velo.partner.Greet',
      version: 1,
      nodes: [
        {
          id: 'greet',
          connector: 'leyyo.flow.code.Code@1',
          inputs: { code, input: { name: '{{$input.name}}' } },
        },
      ],
      edges: [],
    });
    const run = await flowEngine.start(blueprint('return "Hi " + input.name;'), {
      input: { name: '" + (1+1) + "' },
    });
    assert.deepEqual(run.outputs['greet'], { value: 'Hi " + (1+1) + "' });
    assert.throws(
      () => {
        flowEngine.check(blueprint('return "{{$input.name}}";'));
      },
      (e: unknown) => String((e as DeveloperError).params['problem']).includes('reference in code'),
    );
  });

  test('[flow-t366] the service goes on while code runs up to its time limit', async () => {
    flowCode.enable({ timeoutMs: 400 });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    try {
      const loop = await testTool.rejectionOf(flowCode.run('while (true) {}'));
      assert.ok(loop instanceof CodeLimitError);
      assert.ok(ticks > 5, `the event loop ran ${String(ticks)} timers`);
    } finally {
      clearInterval(timer);
    }
  });

  test('[flow-t367] many codes at once share the workers and each gets its own answer', async () => {
    flowCode.enable({ timeoutMs: 2000 });
    const inputs = Array.from({ length: 20 }, (_, index) => index);
    const answers = await Promise.all(
      inputs.map((i) =>
        flowCode.run('globalThis.n = (globalThis.n ?? 0) + 1; return [input, n];', i),
      ),
    );
    // A fresh sandbox per run: nothing one code leaves is seen by the next.
    assert.deepEqual(
      answers,
      inputs.map((i) => [i, 1]),
    );
  });
});
