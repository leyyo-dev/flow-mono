import { beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, Field } from '@leyyo/core';
import { delayedJobs, type DelayedJobFinished } from '@leyyo/delayed';
import { memoryDelayedStore } from '@leyyo/delayed/testing';
import { Entity, entityContext, Repo } from '@leyyo/entity';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { entityMachines } from '@leyyo/flow-entity';
import { stateMachines } from '@leyyo/flow-fsm';

// Every rental company of the platform keeps its own bikes; a reservation lapses after two hours,
// in a delayed job that no call of the company runs.
const FQN = defineNamespace('velo.tenants');
type HoldState = 'free' | 'held';

@Entity(FQN, { isolation: ['tenant'] })
class Hold {
  @Field('leyyo.core.PlainText')
  id!: string;
  @Field('leyyo.core.PlainText')
  state!: HoldState;
}

const holdMachine = stateMachines.define<HoldState, Hold>()({
  name: FQN.of('HoldState'),
  states: ['free', 'held'],
  initial: 'free',
  transitions: { free: { held: true }, held: { free: true } },
  timeouts: { held: { after: 'PT2H', to: 'free' } },
});

/** The tenant of the call: set in a call of a company, missing in a job. */
let tenant: string | undefined;
const finished: DelayedJobFinished[] = [];
let repo: HoldRepo;

class HoldRepo extends Repo<Hold> {
  constructor() {
    super(Hold, { collection: 'holds', ids: 'given' });
  }
}

beforeAll(async () => {
  await MemoryRecordStore.create().attach().connect();
  entityContext.use({
    client: () => 'rental',
    user: () => 'mina',
    isolation: { tenant: () => tenant },
  });
  repo = new HoldRepo();
  delayedJobs.use(memoryDelayedStore());
  delayedJobs.hook({ finished: (e) => void finished.push(e) });
});

describe('timeouts of isolated records', () => {
  test('[flow-t205] the timeout of an isolated record moves it in its own isolation, from a job', async () => {
    const holds = entityMachines.bind(holdMachine, { entity: Hold, field: 'state' });
    tenant = 'velo';
    await holds.create({ id: 'h-1' });
    await holds.move('h-1', { to: 'held' });
    tenant = 'bike-co';
    await holds.create({ id: 'h-1' });
    // The other company holds its own h-1 too: each hold has a job of its own.
    await holds.move('h-1', { to: 'held' });
    // The job runs outside any call of a company.
    tenant = undefined;
    await delayedJobs.runDue(new Date(Date.now() + 3 * 3_600_000));
    for (let index = 0; index < 50 && finished.length === 0; index++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    for (let index = 0; index < 50 && finished.length < 2; index++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(
      finished.map((e) => e.outcome),
      ['ran', 'ran'],
    );
    const stateIn = (value: string): Promise<unknown> =>
      entityContext.runIn({ tenant: value }, async () => (await repo.find('h-1'))?.state);
    assert.deepEqual([await stateIn('velo'), await stateIn('bike-co')], ['free', 'free']);
  });
});
