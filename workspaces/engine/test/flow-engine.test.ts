import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { ConflictError, defineNamespace, DeveloperError, Dto, Field } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  FlowEngineHost,
  flowConnectors,
  flowEngine,
  flowRunStores,
  RunChangedError,
  type FlowRun,
} from '@leyyo/flow-engine';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';

// The web shop of Velo confirms an order: an email to the customer, an SMS when it bounces.
const FQN = defineNamespace('velo.shop');

@Dto()
class MailInput {
  @Field('string')
  to!: string;
  @Field('string')
  subject!: string;
}

const calls: string[] = [];

/** Attaches the connectors of the shop. */
function attachConnectors(): void {
  flowConnectors.attach({
    fqn: FQN.of('OrderPlaced'),
    version: 1,
    kind: 'trigger',
    sideEffects: false,
    listen: () => Promise.resolve(() => Promise.resolve()),
  });
  flowConnectors.attach({
    fqn: FQN.of('SendMail'),
    version: 1,
    kind: 'action',
    input: MailInput,
    ports: [{ name: 'bounced', kind: 'negative' }],
    sideEffects: true,
    execute: ({ input, stepKey }) => {
      calls.push(`mail ${input.to} ${input.subject}`);
      if (input.to.endsWith('@down.example')) {
        throw new ConflictError('The mail server refused', { to: input.to });
      }
      return input.to.endsWith('@gone.example')
        ? { port: 'bounced' }
        : { output: { messageId: `m-${stepKey}` } };
    },
  });
  flowConnectors.attach({
    fqn: FQN.of('SendSms'),
    version: 1,
    kind: 'action',
    sideEffects: true,
    execute: ({ input }) => {
      calls.push(`sms ${JSON.stringify(input)}`);
      return {};
    },
  });
}

const node = (id: string, connector: string, inputs: Record<string, unknown> = {}): NodeJson => ({
  id,
  connector: `velo.shop.${connector}@1`,
  inputs,
});
const edge = (source: string, sourcePort: string, target: string): EdgeJson => ({
  id: `${source}-${sourcePort}-${target}`,
  source,
  sourcePort,
  target,
});

const confirmOrder: BlueprintJson = {
  fqn: 'velo.shop.ConfirmOrder',
  version: 1,
  nodes: [
    node('node-1', 'OrderPlaced'),
    node('node-2', 'SendMail', {
      to: '{{node-1.email}}',
      subject: 'Order {{$input.orderId}} for {{$ctx.tenant}}',
    }),
    node('node-3', 'SendSms', { text: 'Mail {{node-2.messageId}}', order: '{{node-1}}' }),
    node('node-4', 'SendSms', { text: 'Bounced for {{node-1.email}}' }),
    node('node-5', 'SendSms', { text: '{{node-2.error.name}}' }),
  ],
  edges: [
    edge('node-1', 'default', 'node-2'),
    edge('node-2', 'default', 'node-3'),
    edge('node-2', 'bounced', 'node-4'),
    edge('node-2', 'error', 'node-5'),
  ],
};

const start = (email: string, blueprint = confirmOrder): Promise<FlowRun> =>
  flowEngine.start(blueprint, { input: { orderId: 'o-7', email }, ctx: { tenant: 'velo-nl' } });

beforeEach(() => {
  attachConnectors();
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  calls.length = 0;
});

describe('runs', () => {
  test('[flow-t83] a run follows the edges of the ports and completes, the references filled', async () => {
    const run = await start('aiko@mail.example');
    assert.equal(run.status, 'completed');
    assert.deepEqual(calls, [
      'mail aiko@mail.example Order o-7 for velo-nl',
      `sms {"text":"Mail m-${run.id}:node-2:1","order":{"orderId":"o-7","email":"aiko@mail.example"}}`,
    ]);
    assert.deepEqual(run.outputs['node-2'], { messageId: `m-${run.id}:node-2:1` });
    assert.equal(run.steps, 3);
  });

  test('[flow-t84] a port of the connector leads elsewhere', async () => {
    const run = await start('old@gone.example');
    assert.equal(run.status, 'completed');
    assert.deepEqual(calls.at(-1), 'sms {"text":"Bounced for old@gone.example"}');
  });

  test('[flow-t85] a failed step leaves by its error edge with the error', async () => {
    const run = await start('shop@down.example');
    assert.equal(run.status, 'completed');
    assert.deepEqual(calls.at(-1), 'sms {"text":"leyyo.core.ConflictError"}');
    assert.equal((run.outputs['node-2'] as { error: { node: string } }).error.node, 'node-2');
  });

  test('[flow-t86] a failed step without an error edge fails the run, kept in the store', async () => {
    const run = await start('shop@down.example', {
      ...confirmOrder,
      edges: confirmOrder.edges.filter((e) => e.sourcePort !== 'error'),
    });
    assert.equal(run.status, 'failed');
    assert.deepEqual(run.error, {
      name: 'leyyo.core.ConflictError',
      message: 'The mail server refused',
      node: 'node-2',
    });
    assert.deepEqual((await flowEngine.find(run.id))?.status, 'failed');
  });

  test('[flow-t87] an input that breaks the connector DTO is a step error, taken by the error edge', async () => {
    const run = await start('aiko@mail.example', {
      ...confirmOrder,
      nodes: confirmOrder.nodes.map((n) => (n.id === 'node-2' ? { ...n, inputs: { to: 'x' } } : n)),
    });
    assert.equal(run.status, 'completed');
    assert.deepEqual(calls, ['sms {"text":"leyyo.core.ValidationError"}']);
  });
  test('[flow-t258] a reference never reads a secret: the scope holds no secrets', async () => {
    flowEngine.use({ secrets: (key) => (key === 'MAIL_API_KEY' ? 'k-secret' : undefined) });
    const run = await flowEngine.start(
      {
        fqn: 'velo.shop.Leak',
        version: 1,
        nodes: [
          node('node-1', 'SendSms', {
            text: '[{{MAIL_API_KEY}}][{{$secrets.MAIL_API_KEY}}][{{$settings.MAIL_API_KEY}}]',
          }),
        ],
        edges: [],
      },
      { ctx: { tenant: 'velo-nl' } },
    );
    assert.equal(run.status, 'completed');
    assert.deepEqual(calls, ['sms {"text":"[][][]"}']);
    assert.equal(JSON.stringify(run).includes('k-secret'), false);
  });
});

describe('limits and the store', () => {
  test('[flow-t88] a loop stops at maxSteps with RunStepLimitError', async () => {
    flowEngine.configure({ maxSteps: 5 });
    const loop: BlueprintJson = {
      fqn: 'velo.shop.Loop',
      version: 1,
      nodes: [node('node-1', 'SendSms', { text: 'a' }), node('node-2', 'SendSms', { text: 'b' })],
      edges: [edge('node-1', 'default', 'node-2'), edge('node-2', 'default', 'node-1')],
    };
    assert.throws(() => {
      flowEngine.check(loop);
    }, /nothing starts/);
    const fromStart = await flowEngine.start({
      ...loop,
      nodes: [...loop.nodes, node('node-0', 'SendSms')],
      edges: [...loop.edges, edge('node-0', 'default', 'node-1')],
    });
    assert.deepEqual(
      [fromStart.status, fromStart.error?.name, fromStart.steps],
      ['failed', 'leyyo.flow.engine.RunStepLimitError', 5],
    );
  });

  test('[flow-t89] a blueprint with an unknown connector, port or node, or no start, is a developer error', () => {
    const problemOf = (blueprint: BlueprintJson) => {
      try {
        flowEngine.check(blueprint);
        return 'none';
      } catch (e) {
        return String((e as DeveloperError).params['problem']);
      }
    };
    const base = { fqn: 'velo.shop.Bad', version: 1 };
    assert.match(problemOf({ ...base, nodes: [node('n', 'Missing')], edges: [] }), /not attached/);
    assert.match(
      problemOf({
        ...base,
        nodes: [node('n', 'SendSms'), node('m', 'SendSms')],
        edges: [edge('n', 'late', 'm')],
      }),
      /not a port/,
    );
    assert.match(
      problemOf({ ...base, nodes: [node('n', 'SendSms')], edges: [edge('n', 'default', 'x')] }),
      /not a node/,
    );
    assert.match(
      problemOf({ ...base, nodes: [node('n', 'SendSms'), node('n', 'SendSms')], edges: [] }),
      /given twice/,
    );
    assert.match(
      problemOf({
        ...base,
        nodes: [node('n', 'OrderPlaced'), node('m', 'SendSms')],
        edges: [edge('m', 'default', 'n')],
      }),
      /trigger/,
    );
  });

  test('[flow-t90] the run store refuses a write of an old revision', async () => {
    const store = flowRunStores.attachMemory();
    const run = await start('aiko@mail.example');
    const error = await testTool.rejectionOf(store.update({ ...run, revision: 1 }));
    assert.ok(error instanceof RunChangedError);
    assert.equal((await store.find(run.id))?.revision, run.revision);
  });
});

describe('opening the run store', () => {
  test('[flow-t255] the engine opens its run store once at the ready stage; a failed opening is tried again, another store is opened again', async () => {
    let opened = 0;
    let shouldFail = true;
    const memory = flowRunStores.attachMemory('raw');
    const runs = {
      ...memory,
      open: (): Promise<void> => {
        opened++;
        return shouldFail
          ? Promise.reject(new DeveloperError('leyyo.record.missing-collection', 'missing'))
          : Promise.resolve();
      },
    };
    const start = (): Promise<void> => testTool.lifecycle([FlowEngineHost] as never[]).start();
    flowRunStores.attach('main', runs);
    assert.equal(await testTool.rejectionCodeOf(start()), 'leyyo.record.missing-collection');
    assert.equal(opened, 1);
    shouldFail = false;
    await start();
    await start();
    assert.equal(opened, 2);
    flowRunStores.$testReset();
    flowRunStores.attach('main', { ...runs });
    await start();
    assert.equal(opened, 3);
    // A store without open needs nothing.
    flowRunStores.$testReset();
    flowRunStores.attachMemory();
    await start();
  });
});
