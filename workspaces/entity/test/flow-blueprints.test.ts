import { afterEach, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { entityContext, RecordNotFoundError, repositories } from '@leyyo/entity';
import { MemoryRecordStore } from '@leyyo/record/testing';
import {
  BlueprintPublishedError,
  FlowBlueprintEntity,
  FlowBlueprintRecord,
  flowBlueprints,
} from '@leyyo/flow-entity';
import {
  flowBlueprintStores,
  flowConnectors,
  flowEngine,
  FlowTriggerHost,
} from '@leyyo/flow-engine';
import { TransitionNotAllowedError } from '@leyyo/flow-fsm';
import type { BlueprintJson } from '@leyyo/flow-types';

// The shop edits its order flow as a draft, publishes it, and archives it when a new version
// replaces it.
const FQN = defineNamespace('velo.shop');
let listening = 0;

/** Every test edits its own version; the records stay in the store between tests. */
const draft = (text: string, version: number): BlueprintJson => ({
  fqn: 'velo.shop.OnOrder',
  version,
  nodes: [
    { id: 'hook', connector: 'velo.shop.OrderHook@1', inputs: {} },
    { id: 'note', connector: 'velo.shop.Note@1', inputs: { text } },
  ],
  edges: [{ id: 'e1', source: 'hook', sourcePort: 'default', target: 'note' }],
});

beforeAll(async () => {
  await MemoryRecordStore.create().attach().connect();
  entityContext.use({ client: () => 'shop', user: () => 'mina' });
});

beforeEach(() => {
  FlowBlueprintEntity.create().configure({ store: 'main' }).attach();
  flowConnectors.attach({
    fqn: FQN.of('OrderHook'),
    version: 1,
    kind: 'trigger',
    sideEffects: false,
    listen: () => {
      listening++;
      return Promise.resolve(() => {
        listening--;
        return Promise.resolve();
      });
    },
  });
  flowConnectors.attach({
    fqn: FQN.of('Note'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: () => ({}),
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  listening = 0;
});

describe('the life of a blueprint', () => {
  test('[flow-t133] a draft changes until it is published; then it is kept as it was', async () => {
    await flowBlueprints.saveDraft(draft('first', 1));
    await flowBlueprints.saveDraft(draft('second', 1));
    assert.equal((await flowBlueprints.find('velo.shop.OnOrder@1'))?.status, 'draft');
    await flowBlueprints.publish('velo.shop.OnOrder@1');
    const error = await testTool.rejectionOf(flowBlueprints.saveDraft(draft('third', 1)));
    assert.ok(error instanceof BlueprintPublishedError);
    const kept = await flowBlueprints.find('velo.shop.OnOrder@1');
    assert.deepEqual(
      [kept?.status, kept?.blueprint.nodes[1]?.inputs],
      ['published', { text: 'second' }],
    );
  });

  test('[flow-t134] publish lets the triggers listen; archive stops them and publish again resumes', async () => {
    const lifecycle = testTool.lifecycle([FlowTriggerHost] as never[]);
    await lifecycle.start();
    await flowBlueprints.saveDraft(draft('order', 2));
    await flowBlueprints.publish('velo.shop.OnOrder@2');
    assert.equal(listening, 1);
    await flowBlueprints.archive('velo.shop.OnOrder@2');
    assert.equal((await flowBlueprints.find('velo.shop.OnOrder@2'))?.status, 'archived');
    assert.equal(listening, 0);
    await flowBlueprints.publish('velo.shop.OnOrder@2');
    assert.equal(listening, 1);
    await lifecycle.stop();
  });

  test('[flow-t135] moves the machine has not are refused, and a missing version is not found', async () => {
    await flowBlueprints.saveDraft(draft('order', 3));
    const archiving = await testTool.rejectionOf(flowBlueprints.archive('velo.shop.OnOrder@3'));
    assert.ok(archiving instanceof TransitionNotAllowedError);
    await flowBlueprints.publish('velo.shop.OnOrder@3');
    const again = await testTool.rejectionOf(flowBlueprints.publish('velo.shop.OnOrder@3'));
    assert.ok(again instanceof TransitionNotAllowedError);
    const missing = await testTool.rejectionOf(flowBlueprints.publish('velo.shop.None@1'));
    assert.ok(missing instanceof RecordNotFoundError);
  });

  test('[flow-t136] a version the engine saves on start is published, and an archived one still runs', async () => {
    const order: BlueprintJson = { ...draft('order', 1), fqn: 'velo.shop.Direct' };
    const run = await flowEngine.start(order, { input: {} });
    assert.equal((await flowBlueprints.find('velo.shop.Direct@1'))?.status, 'published');
    await flowBlueprints.archive('velo.shop.Direct@1');
    assert.equal(run.status, 'completed');
    const second = await flowEngine.start(order, { input: {} });
    assert.equal(second.status, 'completed');
  });

  test('[flow-t198] the samples of a version are kept with it and give its simulation', async () => {
    await flowBlueprints.saveDraft(draft('order', 5));
    const samples = { note: { done: { output: { ok: true } } } };
    await flowBlueprints.saveSamples('velo.shop.OnOrder@5', samples);
    const kept = await flowBlueprints.find('velo.shop.OnOrder@5');
    assert.deepEqual(kept?.samples, samples);
    const missing = await testTool.rejectionOf(
      flowBlueprints.saveSamples('velo.shop.None@1', samples),
    );
    assert.ok(missing instanceof RecordNotFoundError);
  });

  test('[flow-t210] the record store finds the latest published version, not a draft or an archived one', async () => {
    const store = flowBlueprintStores.get();
    const sheet = (version: number): BlueprintJson => ({
      ...draft('sheet', version),
      fqn: 'velo.shop.Sheet',
    });
    await flowBlueprints.saveDraft(sheet(1));
    await flowBlueprints.publish('velo.shop.Sheet@1');
    await flowBlueprints.saveDraft(sheet(2));
    await flowBlueprints.publish('velo.shop.Sheet@2');
    await flowBlueprints.saveDraft(sheet(3));
    assert.equal((await store.findLatest?.('velo.shop.Sheet'))?.version, 2);
    await flowBlueprints.archive('velo.shop.Sheet@2');
    assert.equal((await store.findLatest?.('velo.shop.Sheet'))?.version, 1);
  });

  test('[flow-t211] versions are exported with their samples and imported as drafts', async () => {
    const book = (version: number): BlueprintJson => ({
      ...draft('book', version),
      fqn: 'velo.shop.Book',
    });
    await flowBlueprints.saveDraft(book(1));
    await flowBlueprints.saveSamples('velo.shop.Book@1', { note: { ok: { output: {} } } });
    const manifest = await flowBlueprints.export(['velo.shop.Book@1'], { withSamples: true });
    assert.deepEqual(Object.keys(manifest.samples ?? {}), ['velo.shop.Book@1']);
    const moved: typeof manifest = {
      ...manifest,
      flows: [book(7)],
      samples: { 'velo.shop.Book@7': { note: {} } },
    };
    assert.deepEqual(await flowBlueprints.import(moved), ['velo.shop.Book@7']);
    const imported = await flowBlueprints.find('velo.shop.Book@7');
    assert.deepEqual([imported?.status, imported?.samples], ['draft', { note: {} }]);
    // A version kept here is left as it is: a second import does not replace its samples.
    await flowBlueprints.import({
      ...moved,
      samples: { 'velo.shop.Book@7': { note: { other: {} } } },
    });
    assert.deepEqual((await flowBlueprints.find('velo.shop.Book@7'))?.samples, { note: {} });
  });

  test('[flow-t215] a version kept before 0.1.10 (no fqn, version or status) is found as the latest published', async () => {
    const store = flowBlueprintStores.get();
    // The record as 0.1.9 wrote it: only the id and the blueprint.
    const old: BlueprintJson = { ...draft('old', 4), fqn: 'velo.shop.Legacy' };
    const repo = repositories.find(FlowBlueprintRecord);
    assert.ok(repo !== undefined);
    await repo.insert({ id: 'velo.shop.Legacy@4', blueprint: old });
    assert.equal((await store.findLatest?.('velo.shop.Legacy'))?.version, 4);
    assert.equal((await flowBlueprints.find('velo.shop.Legacy@4'))?.status, 'published');
  });
});
