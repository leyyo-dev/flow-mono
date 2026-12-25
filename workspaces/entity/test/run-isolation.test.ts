import { afterEach, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, defineNamespace, Field } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { Entity, entityContext, Repo } from '@leyyo/entity';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { entityRunIsolation, FlowTaskEntity } from '@leyyo/flow-entity';
import {
  flowConnectors,
  flowEngine,
  flowTasks,
  flowTaskStores,
  TaskNotFoundError,
} from '@leyyo/flow-engine';
import { FlowRunRecords } from '@leyyo/flow-records';
import type { BlueprintJson } from '@leyyo/flow-types';

// Two rental companies share the platform; each asks its own mechanics to check a returned bike,
// and the check is written as a record of the company.
const FQN = defineNamespace('velo.checks');

@Entity(FQN, { isolation: ['tenant'] })
class Check {
  @Field('leyyo.core.PlainText')
  id!: string;
  @Field('leyyo.core.PlainText')
  verdict!: string;
}

class CheckRepo extends Repo<Check> {
  constructor() {
    super(Check, { collection: 'checks', ids: 'given' });
  }
}

const inspect: BlueprintJson = {
  fqn: 'velo.checks.Inspect',
  version: 1,
  nodes: [
    {
      id: 'check',
      connector: 'leyyo.flow.engine.Task@1',
      ports: [
        { name: 'fit', kind: 'positive' },
        { name: 'repair', kind: 'negative' },
      ],
      inputs: { assignees: { roles: ['mechanic'] } },
    },
    { id: 'write', connector: 'velo.checks.Write@1', inputs: { id: '{{$input.bike}}' } },
  ],
  edges: [
    { id: 'e1', source: 'check', sourcePort: 'fit', target: 'write' },
    { id: 'e2', source: 'check', sourcePort: 'cancelled', target: 'write' },
  ],
};

/** The tenant of the call: set in a call of a company, missing in a job or a system call. */
let tenant: string | undefined;
let checks: CheckRepo;

beforeAll(async () => {
  // The table prefix of the run records is read from the config; outside a lifecycle the tests load it.
  if (!config.isLoaded) {
    config.load({ sources: [testTool.source({})] });
  }
  await MemoryRecordStore.create().attach().connect();
  entityContext.use({
    client: () => 'rental',
    user: () => 'mina',
    isolation: { tenant: () => tenant },
  });
  checks = new CheckRepo();
});

beforeEach(() => {
  FlowRunRecords.create().configure({ store: 'main' }).attach();
  FlowTaskEntity.create().configure({ store: 'main' }).attach();
  flowEngine.use({ isolation: entityRunIsolation });
  flowConnectors.attach({
    fqn: FQN.of('Write'),
    version: 1,
    kind: 'action',
    sideEffects: true,
    execute: async ({ input }) => {
      await checks.insert({ id: (input as { id: string }).id, verdict: 'fit' });
      return {};
    },
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  tenant = undefined;
});

describe('the isolation of runs on records and tasks on entities', () => {
  test('[flow-t236] a task of tenant A is never listed, found or answered by tenant B with the same role', async () => {
    tenant = 'velo';
    const run = await flowEngine.start(inspect, { input: { bike: 'b-1' } });
    testMatch.same(run.isolation, { tenant: 'velo' });
    const id = `${run.id}:check:1`;
    assert.equal(
      (await flowTasks.inbox({ user: 'mina', roles: ['mechanic'] })).pagination.total,
      1,
    );
    // The abuse case: a mechanic of another company holds a role of the same name.
    tenant = 'bike-co';
    assert.equal((await flowTasks.inbox({ user: 'eda', roles: ['mechanic'] })).pagination.total, 0);
    assert.equal(await flowTaskStores.get().find(id), undefined);
    const refused = await testTool.rejectionOf(
      flowTasks.complete(id, { user: 'eda', roles: ['mechanic'] }, 'fit'),
    );
    assert.ok(refused instanceof TaskNotFoundError);
    tenant = 'velo';
    assert.equal(
      (await flowTasks.inbox({ user: 'mina', roles: ['mechanic'] })).pagination.total,
      1,
    );
  });

  test('[flow-t237] a run goes on in its tenant when a call without one (a webhook, a job) moves it', async () => {
    tenant = 'velo';
    const run = await flowEngine.start(inspect, { input: { bike: 'b-2' } });
    tenant = undefined;
    // Only the system reaches the task without the tenant; an actor does not (flow-t364).
    await flowTasks.cancel(`${run.id}:check:1`);
    assert.equal((await flowEngine.find(run.id))?.status, 'completed');
    // The step wrote the record of its run's tenant, never a record of no tenant.
    tenant = 'velo';
    testMatch.like(await checks.find('b-2'), { id: 'b-2' });
    tenant = 'bike-co';
    assert.equal(await checks.find('b-2'), undefined);
  });

  test('[flow-t239] a run kept in system records is found by id only in its tenant, or by a call without one', async () => {
    tenant = 'velo';
    const run = await flowEngine.start(inspect, { input: { bike: 'b-3' } });
    assert.equal((await flowEngine.find(run.id))?.status, 'waiting');
    // The abuse case: a call of another company reads the run, its input and its tasks by id.
    tenant = 'bike-co';
    assert.equal(await flowEngine.find(run.id), undefined);
    assert.equal(await flowEngine.cancel(run.id), undefined);
    tenant = undefined;
    assert.equal((await flowEngine.find(run.id))?.status, 'waiting');
  });

  test('[flow-t364] an actor in a call without a tenant sees and answers no task of a tenant', async () => {
    const mina = { user: 'mina', roles: ['mechanic'] };
    const before = (await flowTasks.inbox(mina)).pagination.total;
    tenant = 'velo';
    const run = await flowEngine.start(inspect, { input: { bike: 'b-4' } });
    const id = `${run.id}:check:1`;
    // A route without the tenant middleware: the same role exists in every tenant.
    tenant = undefined;
    assert.equal((await flowTasks.inbox(mina)).pagination.total, before);
    for (const act of [
      () => flowTasks.complete(id, mina, 'fit'),
      () => flowTasks.claim(id, mina),
      () => flowTasks.release(id, mina),
      () => flowTasks.delegate(id, mina, 'deniz'),
      () => flowTasks.snooze(id, mina, 1000),
    ]) {
      assert.ok((await testTool.rejectionOf(act())) instanceof TaskNotFoundError);
    }
    // The system, which acts for nobody, still reaches it.
    assert.equal((await flowTasks.find(id))?.status, 'open');
    assert.equal((await flowTasks.cancel(id)).status, 'cancelled');
    // A task opened without a tenant is answered without one.
    const own = await flowEngine.start(inspect, { input: { bike: 'b-5' } });
    assert.equal((await flowTasks.claim(`${own.id}:check:1`, mina)).claimedBy, 'mina');
    assert.equal((await flowTasks.inbox(mina)).pagination.total, before + 1);
  });
});
