import { afterEach, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, defineNamespace } from '@leyyo/core';
import { delayedJobs } from '@leyyo/delayed';
import { memoryDelayedStore } from '@leyyo/delayed/testing';
import { entityContext } from '@leyyo/entity';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { delayedDelayer, entityBlueprintStore } from '@leyyo/flow-entity';
import { flowConnectors, flowEngine } from '@leyyo/flow-engine';
import { recordsRunStore } from '@leyyo/flow-records';
import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';
import { testTool } from '@leyyo/core/testing';

// The web shop of Velo waits for a bank transfer, its runs kept as system records, its blueprints
// as entity records and its waits woken by delayed jobs.
const FQN = defineNamespace('velo.shop');
const DAY = 86_400_000;
const visited: string[] = [];

const node = (id: string, connector: string, inputs: Record<string, unknown> = {}): NodeJson => ({
  id,
  connector,
  inputs,
});
const note = (id: string): NodeJson => node(id, 'velo.shop.Note@1', { text: id });
const edge = (source: string, sourcePort: string, target: string): EdgeJson => ({
  id: `${source}-${sourcePort}-${target}`,
  source,
  sourcePort,
  target,
});
const awaitPayment: BlueprintJson = {
  fqn: 'velo.shop.AwaitPayment',
  version: 1,
  nodes: [
    note('placed'),
    node('paid', 'leyyo.flow.engine.Wait@1', {
      signal: 'order-paid',
      key: '{{$input.orderId}}',
      timeoutMs: 3 * DAY,
    }),
    note('ship'),
    note('remind'),
  ],
  edges: [
    edge('placed', 'default', 'paid'),
    edge('paid', 'default', 'ship'),
    edge('paid', 'timeout', 'remind'),
  ],
};
const runs = recordsRunStore();

beforeAll(async () => {
  // The table prefix of the run records is read from the config; outside a lifecycle the tests load it.
  if (!config.isLoaded) {
    config.load({ sources: [testTool.source({})] });
  }
  await MemoryRecordStore.create().attach().connect();
  entityContext.use({ client: () => 'shop', user: () => 'mina' });
});

beforeEach(() => {
  delayedJobs.use(memoryDelayedStore());
  flowEngine.use({
    runs,
    blueprints: entityBlueprintStore(),
    delayer: delayedDelayer('leyyo.flow.engine', (id, at) => flowEngine.wake(id, new Date(at))),
  });
  flowConnectors.attach({
    fqn: FQN.of('Note'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: ({ input }) => {
      visited.push((input as { text: string }).text);
      return {};
    },
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  delayedJobs.$testReset();
  visited.length = 0;
});

describe('runs woken by delayed jobs', () => {
  test('[flow-t116] a delayed job wakes a run at its time, past restarts', async () => {
    const run = await flowEngine.start(awaitPayment, { input: { orderId: 'o-2' } });
    await delayedJobs.runDue(new Date(Date.now() + 4 * DAY));
    for (let index = 0; index < 50 && visited.length < 2; index++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(
      [(await runs.find(run.id))?.status, visited],
      ['completed', ['placed', 'remind']],
    );
  });
});
