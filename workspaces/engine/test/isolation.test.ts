import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import { defineNamespace } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  flowConnectors,
  flowEngine,
  flowRunStores,
  flowTasks,
  TaskNotFoundError,
  type FlowIsolation,
} from '@leyyo/flow-engine';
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
  test('[flow-t361] a run without a tenant that a call of a tenant goes on with never runs in that tenant', async () => {
    const runs = flowRunStores.attachMemory();
    flowEngine.use({ isolation });
    const run = await flowEngine.start(shipAfterPayment, { input: { orderId: 'o8' } });
    // Its process died after the payment came; the recovery runs in a call of shop B.
    await runs.update({
      ...run,
      status: 'running',
      waits: [],
      queue: [{ node: 'ship' }],
      leaseUntil: new Date(0).toISOString(),
    });
    await tenantOf.run({ tenant: 'shop-b' }, () => flowEngine.recover());
    testMatch.same(
      seen.map((t) => t ?? ''),
      ['', ''],
    );
  });

  test('[flow-t362] a flow called by a run that goes on in a webhook runs as the tenant of its caller', async () => {
    flowEngine.use({ isolation });
    const callee: BlueprintJson = {
      fqn: 'velo.tenants.Ship',
      version: 1,
      nodes: [node('ship', 'velo.tenants.Probe@1')],
      edges: [],
    };
    await flowEngine.activate(callee);
    const caller: BlueprintJson = {
      ...shipAfterPayment,
      fqn: 'velo.tenants.CallAfterPayment',
      nodes: [
        ...shipAfterPayment.nodes.slice(0, 2),
        node('ship', 'leyyo.flow.engine.FlowCall@1', { flow: 'velo.tenants.Ship@1' }),
      ],
    };
    await tenantOf.run({ tenant: 'shop-a' }, () =>
      flowEngine.start(caller, { input: { orderId: 'o9' } }),
    );
    await flowEngine.signal('order-paid', 'o9');
    testMatch.same(seen, ['shop-a', 'shop-a']);
  });

  test('[flow-t234] a run keeps the tenant of the call that started it; a signal of another tenant never moves it', async () => {
    flowEngine.use({ isolation });
    const run = await tenantOf.run({ tenant: 'shop-a' }, () =>
      flowEngine.start(shipAfterPayment, { input: { orderId: 'o1' } }),
    );
    testMatch.same(run.isolation, { tenant: 'shop-a' });
    assert.equal(run.status, 'waiting');
    // The abuse case: the signal comes in a call of another tenant; it moves no run of shop A.
    const moved = await tenantOf.run({ tenant: 'shop-b' }, () =>
      flowEngine.signal('order-paid', 'o1', { from: 'shop-b' }),
    );
    assert.equal(moved, 0);
    testMatch.same(seen, ['shop-a']);
    // The shop's own call, and a webhook that carries no tenant, do.
    await tenantOf.run({ tenant: 'shop-a' }, () => flowEngine.signal('order-paid', 'o1'));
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
    assert.equal(
      await tenantOf.run({ tenant: 'shop-b' }, () => flowEngine.signal('order-paid', 'o4')),
      0,
    );
    await flowEngine.signal('order-paid', 'o4');
    testMatch.same(seen, [undefined, undefined, undefined]);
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

  test('[flow-t365] the tasks kept in memory belong to the tenant of their run too', async () => {
    flowEngine.use({ isolation });
    const ask: BlueprintJson = {
      fqn: 'velo.tenants.Ask',
      version: 1,
      nodes: [
        {
          id: 'ask',
          connector: 'leyyo.flow.engine.Task@1',
          ports: [
            { name: 'yes', kind: 'positive' },
            { name: 'no', kind: 'negative' },
          ],
          inputs: { assignees: { roles: ['manager'] } },
        },
      ],
      edges: [],
    };
    const mina = { user: 'mina', roles: ['manager'] };
    const inbox = async (tenant?: string): Promise<number> => {
      const read = () => flowTasks.inbox(mina);
      const page = await (tenant === undefined ? read() : tenantOf.run({ tenant }, read));
      return page.pagination.total;
    };
    const run = await tenantOf.run({ tenant: 'shop-a' }, () => flowEngine.start(ask));
    assert.deepEqual([await inbox('shop-a'), await inbox('shop-b'), await inbox()], [1, 0, 0]);
    const id = `${run.id}:ask:1`;
    const e = await testTool.rejectionOf(
      tenantOf.run({ tenant: 'shop-b' }, () => flowTasks.complete(id, mina, 'yes')),
    );
    assert.ok(e instanceof TaskNotFoundError);
    await tenantOf.run({ tenant: 'shop-a' }, () => flowTasks.complete(id, mina, 'yes'));
    assert.equal((await flowEngine.find(run.id))?.status, 'completed');
  });
});
