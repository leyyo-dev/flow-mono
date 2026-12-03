import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import { defineNamespace } from '@leyyo/core';
import { testMatch } from '@leyyo/core/testing';
import { flowConnectors, flowEngine, type FlowIsolation } from '@leyyo/flow-engine';
import type { BlueprintJson, NodeJson } from '@leyyo/flow-types';

// Two shops of Velo share one service; an order of one shop waits for its payment and ships it.
const FQN = defineNamespace('velo.tenants');
/** The tenant of the active call, as an application's context reader keeps it. */
const tenantOf = new AsyncLocalStorage<Readonly<Record<string, string>>>();
/** The tenant each step ran as. */
const seen: (string | undefined)[] = [];
/** The signed-in user of the active call, kept apart from its tenant. */
const userOf = new AsyncLocalStorage<string>();
/** The user each step ran as. */
const users: (string | undefined)[] = [];

const isolation: FlowIsolation = {
  capture: () => tenantOf.getStore(),
  runIn: (values, work) => tenantOf.run(values, work),
};

const node = (id: string, connector: string, inputs: Record<string, unknown> = {}): NodeJson => ({
  id,
  connector,
  inputs,
});

const shipAfterPayment: BlueprintJson = {
  fqn: 'velo.tenants.ShipAfterPayment',
  version: 1,
  nodes: [
    node('placed', 'velo.tenants.Probe@1'),
    node('paid', 'leyyo.flow.engine.Wait@1', { signal: 'order-paid', key: '{{$input.orderId}}' }),
    node('ship', 'velo.tenants.Probe@1'),
  ],
  edges: [
    { id: 'e1', source: 'placed', sourcePort: 'default', target: 'paid' },
    { id: 'e2', source: 'paid', sourcePort: 'default', target: 'ship' },
  ],
};

beforeEach(() => {
  flowConnectors.attach({
    fqn: FQN.of('Probe'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    execute: () => {
      seen.push(tenantOf.getStore()?.['tenant']);
      users.push(userOf.getStore());
      return {};
    },
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  seen.length = 0;
  users.length = 0;
});

describe('the isolation of a run', () => {
  test('[flow-t234] a run keeps the tenant of the call that started it; a step woken by another tenant still runs as it', async () => {
    flowEngine.use({ isolation });
    const run = await tenantOf.run({ tenant: 'shop-a' }, () =>
      flowEngine.start(shipAfterPayment, { input: { orderId: 'o1' } }),
    );
    testMatch.same(run.isolation, { tenant: 'shop-a' });
    assert.equal(run.status, 'waiting');
    // The abuse case: the signal comes in a call of another tenant (a webhook, a job of shop B).
    await tenantOf.run({ tenant: 'shop-b' }, () => flowEngine.signal('order-paid', 'o1'));
    testMatch.same(seen, ['shop-a', 'shop-a']);
    // Outside any call (a timer, a take-over) it runs as its tenant too.
    const second = await tenantOf.run({ tenant: 'shop-a' }, () =>
      flowEngine.start(shipAfterPayment, { input: { orderId: 'o2' } }),
    );
    seen.length = 0;
    await flowEngine.signal('order-paid', 'o2');
    testMatch.same(seen, ['shop-a']);
    assert.equal((await flowEngine.drive(second.id))?.status, 'completed');
  });

  test('[flow-t235] without an isolation attached, or a call without one, a run keeps none and runs as it is', async () => {
    const plain = await flowEngine.start(shipAfterPayment, { input: { orderId: 'o3' } });
    assert.equal('isolation' in plain, false);
    flowEngine.use({ isolation });
    const global = await flowEngine.start(shipAfterPayment, { input: { orderId: 'o4' } });
    assert.equal('isolation' in global, false);
    await tenantOf.run({ tenant: 'shop-b' }, () => flowEngine.signal('order-paid', 'o4'));
    // A run without an isolation is never put into one; the step sees the call it runs in.
    testMatch.same(seen, [undefined, undefined, 'shop-b']);
  });

  test('[flow-t238] a call of tenant B never finds, cancels, wakes or drives a run of tenant A; a call without a tenant does', async () => {
    flowEngine.use({ isolation });
    const run = await tenantOf.run({ tenant: 'shop-a' }, () =>
      flowEngine.start(shipAfterPayment, { input: { orderId: 'o5' } }),
    );
    // The abuse case: shop B guesses or learns the run id of shop A.
    await tenantOf.run({ tenant: 'shop-b' }, async () => {
      assert.equal(await flowEngine.find(run.id), undefined);
      assert.equal(await flowEngine.cancel(run.id), undefined);
      assert.equal(await flowEngine.wake(run.id), undefined);
      assert.equal(await flowEngine.drive(run.id), undefined);
    });
    // Nothing moved it: shop A, and a job without a tenant, still find it waiting.
    const own = await tenantOf.run({ tenant: 'shop-a' }, () => flowEngine.find(run.id));
    assert.equal(own?.status, 'waiting');
    assert.equal((await flowEngine.find(run.id))?.status, 'waiting');
    // A run without a tenant is not one of shop B either.
    const global = await flowEngine.start(shipAfterPayment, { input: { orderId: 'o6' } });
    assert.equal(
      await tenantOf.run({ tenant: 'shop-b' }, () => flowEngine.find(global.id)),
      undefined,
    );
    const cancelled = await tenantOf.run({ tenant: 'shop-a' }, () => flowEngine.cancel(run.id));
    assert.equal(cancelled?.status, 'cancelled');
  });

  test('[flow-t260] a run keeps only the isolation of its call, never the identity of its caller', async () => {
    flowEngine.use({ isolation });
    const run = await userOf.run('mina', () =>
      tenantOf.run({ tenant: 'shop-a' }, () =>
        flowEngine.start(shipAfterPayment, { input: { orderId: 'o7' } }),
      ),
    );
    assert.equal(JSON.stringify(run).includes('mina'), false);
    // The payment comes in a job: the step runs as shop A, but as nobody.
    await flowEngine.signal('order-paid', 'o7');
    testMatch.same(
      [seen, users],
      [
        ['shop-a', 'shop-a'],
        ['mina', undefined],
      ],
    );
  });
});
