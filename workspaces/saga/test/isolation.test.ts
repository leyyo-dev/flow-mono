import { afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Field } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { Command, CommandDto, CommandHandler, commands, type CommandExecutor } from '@leyyo/cqrs';
import { Entity, entityContext, Repo } from '@leyyo/entity';
import { MemoryEntityStore } from '@leyyo/entity/testing';
import { sagas, type Saga } from '@leyyo/flow-saga';

// Two rental companies share the platform; a booking saga writes a parcel of the company that
// booked it, also when the run goes on in a pod that serves another company.
@Entity('velo.isolated.Parcel', { isolation: ['tenant'] })
class Parcel {
  @Field('leyyo.core.PlainText') id!: string;
}

class ParcelRepo extends Repo<Parcel> {
  constructor() {
    super(Parcel, { collection: 'parcels', ids: 'given' });
  }
}

@Command()
class BookParcel extends CommandDto {
  @Field('string') orderId!: string;
}

/** The tenant each booking ran as. */
const bookedAs: (string | undefined)[] = [];
/** The tenant of the call: set in a call of a company, missing in a job. */
let tenant: string | undefined;
let parcels: ParcelRepo;

@CommandHandler(BookParcel)
class BookParcelHandler implements CommandExecutor<BookParcel> {
  async execute(c: BookParcel): Promise<void> {
    bookedAs.push(entityContext.isolation('tenant'));
    await parcels.insert({ id: c.orderId });
  }
}

@Command()
class NoteTenant extends CommandDto {
  @Field('string') orderId!: string;
}

@CommandHandler(NoteTenant)
class NoteTenantHandler implements CommandExecutor<NoteTenant> {
  execute(): void {
    bookedAs.push(entityContext.isolation('tenant'));
  }
}

const FQN = 'velo.isolated.Book';

function defineBook(): Saga<{ orderId: string }> {
  return sagas.define<{ orderId: string }>({
    fqn: FQN,
    steps: [
      { name: 'book', run: (data) => Object.assign(new BookParcel(), { orderId: data.orderId }) },
    ],
  });
}

async function withHandlers(work: () => Promise<void>): Promise<void> {
  const lifecycle = testTool.lifecycle([BookParcelHandler, NoteTenantHandler] as never[]);
  await lifecycle.start();
  try {
    await work();
  } finally {
    await lifecycle.stop();
  }
}

beforeAll(async () => {
  await MemoryEntityStore.create().attach().connect();
  entityContext.use({ client: () => 'rental', isolation: { tenant: () => tenant } });
  parcels = new ParcelRepo();
});

afterEach(() => {
  commands.$testReset();
  sagas.$testReset();
  bookedAs.length = 0;
  tenant = undefined;
});

describe('the isolation of a saga run', () => {
  test('[saga-t55] a run keeps the tenant of its start; a run taken over by a pod of another tenant still runs as it', async () => {
    const saga = defineBook();
    await withHandlers(async () => {
      tenant = 'velo';
      const run = await saga.start({ orderId: 'o1' });
      testMatch.same(run.isolation, { tenant: 'velo' });
      // A run whose pod died before its step: its lease is over, any pod takes it over.
      await sagas.runs.insert({
        id: 'r-2',
        saga: FQN,
        status: 'running',
        step: 0,
        steps: ['book'],
        data: { orderId: 'o2' },
        isolation: { tenant: 'velo' },
        results: {},
        attempts: 1,
        owner: 'dead-pod',
        leaseUntil: new Date(Date.now() - 1000).toISOString(),
      });
      // The abuse case: the recovery runs in a call of another company.
      tenant = 'bike-co';
      assert.equal(await sagas.recover(), 1);
      testMatch.same(bookedAs, ['velo', 'velo']);
      assert.equal(await parcels.find('o2'), undefined);
      tenant = 'velo';
      testMatch.like(await parcels.find('o2'), { id: 'o2' });
    });
  });

  test('[saga-t56] a run started without a tenant keeps none', async () => {
    const saga = sagas.define<{ orderId: string }>({
      fqn: 'velo.isolated.Notify',
      steps: [
        { name: 'note', run: (data) => Object.assign(new NoteTenant(), { orderId: data.orderId }) },
      ],
    });
    await withHandlers(async () => {
      const run = await saga.start({ orderId: 'o3' });
      assert.equal(run.status, 'completed');
      assert.equal('isolation' in run, false);
      testMatch.same(bookedAs, [undefined]);
    });
  });
});
