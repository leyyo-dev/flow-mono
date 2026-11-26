import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { flowConnectors, flowEngine } from '@leyyo/flow-engine';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';

// The shop tries its confirmation flow in the editor before it publishes it.
const FQN = defineNamespace('velo.shop');
let sent = 0;

const node = (id: string, connector: string, inputs: Record<string, unknown> = {}): NodeJson => ({
  id,
  connector,
  inputs,
});
const edge = (source: string, sourcePort: string, target: string): EdgeJson => ({
  id: `${source}-${sourcePort}-${target}`,
  source,
  sourcePort,
  target,
});

/** Mails the customer, texts on a bounce, waits a day and thanks them with a signed link. */
const confirm: BlueprintJson = {
  fqn: 'velo.shop.Confirm',
  version: 1,
  nodes: [
    node('mail', 'velo.shop.SendEmail@1', { to: '{{$input.email}}' }),
    node('sms', 'velo.shop.SendSms@1', { to: '{{$input.phone}}' }),
    node('later', 'leyyo.flow.engine.Delay@1', { delayMs: 86_400_000 }),
    node('thanks', 'velo.shop.Sign@1', { path: '/thanks/{{$input.order}}' }),
  ],
  edges: [
    edge('mail', 'default', 'later'),
    edge('mail', 'error', 'sms'),
    edge('sms', 'default', 'later'),
    edge('later', 'default', 'thanks'),
  ],
};
const samples = {
  mail: {
    delivered: { output: { id: 'm-1' } },
    bounced: { error: { name: 'velo.shop.BouncedError' } },
  },
  sms: { sent: { output: { id: 's-1' } } },
};

beforeEach(() => {
  const sender = (fqn: string, examples?: unknown[]): void => {
    flowConnectors.attach({
      fqn: FQN.of(fqn),
      version: 1,
      kind: 'action',
      sideEffects: true,
      output: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string' } },
        ...(examples === undefined ? {} : { examples }),
      },
      execute: () => {
        sent++;
        return { output: { id: 'real' } };
      },
    });
  };
  sender('SendEmail');
  sender('SendSms', [{ id: 'example' }]);
  flowConnectors.attach({
    fqn: FQN.of('Sign'),
    version: 1,
    kind: 'transform',
    sideEffects: false,
    secrets: ['SIGN_KEY'],
    execute: ({ input, secrets }) => ({
      output: { url: `${(input as { path: string }).path}?key=${secrets['SIGN_KEY'] ?? ''}` },
    }),
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  sent = 0;
});

describe('simulation', () => {
  test('[flow-t156] samples stand in for side effects, pure nodes run, time passes, secrets stay unread', async () => {
    const simulation = await flowEngine.simulate(confirm, {
      input: { email: 'ada@velo.test', order: 'o-9' },
      samples,
    });
    assert.deepEqual(
      [simulation.status, sent, simulation.unreached, simulation.problems],
      ['completed', 0, ['sms'], []],
    );
    assert.deepEqual(
      simulation.steps.map((s) => [s.node, s.port, s.isSampled]),
      [
        ['mail', 'default', true],
        ['later', undefined, false],
        ['thanks', 'default', false],
      ],
    );
    assert.deepEqual(simulation.outputs['thanks'], { url: '/thanks/o-9?key=<secret:SIGN_KEY>' });
    assert.equal(await flowEngine.find('simulation'), undefined);
  });

  test('[flow-t157] a scenario picks a sample: an error sample leads by the error edge', async () => {
    const simulation = await flowEngine.simulate(confirm, {
      input: { phone: '+90 555' },
      samples,
      scenario: { mail: 'bounced' },
    });
    assert.deepEqual(
      simulation.steps.map((s) => [s.node, s.port ?? s.error?.name]),
      [
        ['mail', 'velo.shop.BouncedError'],
        ['sms', 'default'],
        ['later', undefined],
        ['thanks', 'default'],
      ],
    );
    assert.deepEqual(simulation.steps[1]?.isSampled, true);
  });

  test('[flow-t158] a list of samples answers one visit each in a loop, its last one kept', async () => {
    const loop: BlueprintJson = {
      fqn: 'velo.shop.Remind',
      version: 1,
      nodes: [
        node('start', 'leyyo.flow.engine.Delay@1', { delayMs: 1 }),
        node('each', 'leyyo.flow.engine.Foreach@1', { items: ['a', 'b', 'c'] }),
        node('mail', 'velo.shop.SendEmail@1', {}),
      ],
      edges: [
        edge('start', 'default', 'each'),
        edge('each', 'each', 'mail'),
        edge('mail', 'default', 'each'),
      ],
    };
    const simulation = await flowEngine.simulate(loop, {
      samples: { mail: { rounds: [{ output: { id: '1' } }, { output: { id: '2' } }] } },
    });
    assert.deepEqual(
      simulation.steps.filter((s) => s.node === 'mail').map((s) => (s.output as { id: string }).id),
      ['1', '2', '2'],
    );
  });

  test('[flow-t159] problems: a sample off its schema or port, a side effect without a sample', async () => {
    const off = await flowEngine.simulate(confirm, {
      samples: { mail: { odd: { output: { id: 7 }, port: 'maybe' } } },
    });
    assert.deepEqual(off.problems, [
      'the sample of mail leaves by maybe, which the node does not have',
      'the sample of mail does not fit its output schema',
    ]);
    const bare = await flowEngine.simulate(confirm, { scenario: {} });
    assert.deepEqual(
      [bare.status, bare.error?.name, bare.problems],
      ['failed', 'leyyo.flow.engine.no-sample', ['the node mail has side effects and no sample']],
    );
    const example = await flowEngine.simulate(confirm, {
      samples: { mail: { bounced: samples.mail.bounced } },
    });
    assert.deepEqual(example.outputs['sms'], { id: 'example' });
  });

  test('[flow-t160] a task answered by a sample, a signal nobody answers, an unknown sample', async () => {
    const approval: BlueprintJson = {
      fqn: 'velo.shop.Refund',
      version: 1,
      nodes: [
        {
          ...node('approve', 'leyyo.flow.engine.Task@1', { assignees: { roles: ['support'] } }),
          ports: [
            { name: 'approve', kind: 'positive' },
            { name: 'reject', kind: 'negative' },
          ],
        },
        node('paid', 'leyyo.flow.engine.Wait@1', { signal: 'refund-paid', key: 'r-1' }),
      ],
      edges: [edge('approve', 'approve', 'paid')],
    };
    const simulation = await flowEngine.simulate(approval, {
      samples: { approve: { yes: { port: 'approve', output: { user: 'deniz' } } } },
    });
    assert.deepEqual(
      [simulation.status, simulation.problems],
      ['waiting', ['the node paid waits for a signal that no sample answers']],
    );
    const unknown = await testTool.rejectionOf(
      flowEngine.simulate(approval, { samples: { approve: {} }, scenario: { approve: 'maybe' } }),
    );
    assert.equal((unknown as DeveloperError).code, 'leyyo.flow.engine.unknown-sample');
  });

  test('[flow-t185] a step that waits has no port in the trace; a scenario for a node without samples is refused', async () => {
    const simulation = await flowEngine.simulate(confirm, { samples });
    const later = simulation.steps.find((s) => s.node === 'later');
    assert.deepEqual([later?.port, later?.isWaiting], [undefined, true]);
    const unknown = await testTool.rejectionOf(
      flowEngine.simulate(confirm, { samples, scenario: { thanks: 'signed' } }),
    );
    assert.equal((unknown as DeveloperError).code, 'leyyo.flow.engine.unknown-sample');
  });

  test('[flow-t196] the scenarios of failures come from the samples that leave by negative or error ports', () => {
    const approval: BlueprintJson = {
      fqn: 'velo.shop.Approve',
      version: 1,
      nodes: [
        {
          ...node('approve', 'leyyo.flow.engine.Task@1', { assignees: { roles: ['support'] } }),
          ports: [
            { name: 'approve', kind: 'positive' },
            { name: 'reject', kind: 'negative' },
          ],
        },
        node('mail', 'velo.shop.SendEmail@1', {}),
      ],
      edges: [edge('approve', 'approve', 'mail')],
    };
    const scenarios = flowEngine.scenarios(approval, {
      approve: { yes: { port: 'approve' }, no: { port: 'reject' } },
      mail: {
        sent: { output: { id: 'm' } },
        bounced: { error: { name: 'velo.shop.BouncedError' } },
      },
    });
    assert.deepEqual(scenarios, [
      { name: 'approve:no', scenario: { approve: 'no' } },
      { name: 'mail:bounced', scenario: { mail: 'bounced' } },
    ]);
  });

  test('[flow-t197] a called flow is simulated with its own samples; the trace keeps it and the states', async () => {
    const charge: BlueprintJson = {
      fqn: 'velo.shop.Charge',
      version: 1,
      nodes: [node('mail', 'velo.shop.SendEmail@1', { to: '{{$input.email}}' })],
      edges: [],
    };
    await flowEngine.activate(charge);
    const order: BlueprintJson = {
      fqn: 'velo.shop.Order',
      version: 1,
      nodes: [
        node('pay', 'leyyo.flow.engine.FlowCall@1', {
          flow: 'velo.shop.Charge@1',
          input: { email: '{{$input.email}}' },
        }),
        node('each', 'leyyo.flow.engine.Foreach@1', { items: ['a'] }),
      ],
      edges: [edge('pay', 'default', 'each')],
    };
    const simulation = await flowEngine.simulate(order, {
      input: { email: 'ada@velo.test' },
      callees: { 'velo.shop.Charge@1': { samples: { mail: { sent: { output: { id: 'm-5' } } } } } },
    });
    const pay = simulation.steps.find((s) => s.node === 'pay');
    assert.deepEqual(
      [simulation.status, pay?.port, pay?.output, pay?.callee?.steps.map((s) => s.node)],
      ['completed', 'default', { mail: { id: 'm-5' } }, ['mail']],
    );
    assert.notEqual(simulation.steps.find((s) => s.node === 'each')?.state, undefined);
  });
});
