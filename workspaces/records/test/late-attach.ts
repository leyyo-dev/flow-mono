import { test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, defineNamespace, SchemaConfig } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { flowConnectors, flowEngine, FlowEngineHost } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';
import type { RecordStore } from '@leyyo/record';
import { recordsRunStore } from './run-store-suite.ts';

/** A record store of its own place, without the collections of the runs. */
interface EmptyPlace {
  readonly store: RecordStore;
  readonly dispose: () => Promise<void>;
}

const FQN = defineNamespace('velo.late');
const awaitPayment: BlueprintJson = {
  fqn: 'velo.late.AwaitPayment',
  version: 1,
  nodes: [
    {
      id: 'paid',
      connector: 'leyyo.flow.engine.Wait@1',
      inputs: { signal: 'late-paid', key: '{{$input.orderId}}', timeoutMs: 86_400_000 },
    },
    { id: 'ship', connector: 'velo.late.Ship@1', inputs: {} },
  ],
  edges: [{ id: 'e1', source: 'paid', sourcePort: 'default', target: 'ship' }],
};

/** Attaches the connector of the blueprint; `flowEngine.$testReset` leaves it. */
function attachShip(): void {
  flowConnectors.attach({
    fqn: FQN.of('Ship'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: () => ({}),
  });
}

/** The records store attached while the application runs, on the record store of `place`. */
export function lateAttachTest(name: string, place: () => Promise<EmptyPlace>): void {
  test(`[flow-t304] on ${name}: a records store attached while the application runs is opened as it is attached: a call before the schema step fails with the missing collection, the call after it opens the store and the flow runs`, async () => {
    const target = await place();
    flowEngine.$testReset();
    flowConnectors.$testReset();
    attachShip();
    // The one that runs; stopped at the end whatever failed.
    let running = testTool.lifecycle([FlowEngineHost]);
    const start = (orderId: string): ReturnType<typeof flowEngine.start> =>
      flowEngine.start(awaitPayment, { input: { orderId } });
    try {
      // Staging and production: the collections wait for `leyyo run core.schema`.
      config.$testSet(SchemaConfig, { onStart: false });
      await running.start();
      const runs = recordsRunStore({ store: target.store.name }, 'main');
      assert.equal(await testTool.rejectionCodeOf(start('o-1')), 'leyyo.record.missing-collection');
      await runs.applySchema();
      const run = await start('o-1');
      testMatch.like(await runs.find(run.id), { status: 'waiting' });
      assert.equal(await flowEngine.signal('late-paid', 'o-1'), 1);
      testMatch.like(await flowEngine.find(run.id), { status: 'completed' });
      await running.stop();
      flowEngine.$testReset();

      // Development and test: the opening makes the collections; a call in the same turn waits.
      config.$testSet(SchemaConfig, {});
      running = testTool.lifecycle([FlowEngineHost]);
      await running.start();
      recordsRunStore({ store: target.store.name }, 'main');
      testMatch.like(await start('o-2'), { status: 'waiting' });
      assert.equal(await flowEngine.signal('late-paid', 'o-2'), 1);
    } finally {
      config.$testSet(SchemaConfig, {});
      await running.stop();
      flowConnectors.$testReset();
      flowEngine.$testReset();
      await target.dispose();
    }
  }, 240_000);
}
