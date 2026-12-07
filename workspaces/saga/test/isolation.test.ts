import { afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError, Field, ForbiddenError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { Command, CommandDto, CommandHandler, commands, type CommandExecutor } from '@leyyo/cqrs';
import { Entity, entityContext, RecordNotFoundError, Repo } from '@leyyo/entity';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { sagas, type Saga } from '@leyyo/flow-saga';

// Two rental companies share the platform; a booking saga writes a parcel of the company that
// booked it, also when the run goes on in a pod that serves another company.
@Entity('velo.isolated.Parcel', { isolation: ['tenant'] })
class Parcel {
  @Field('leyyo.core.PlainText')
  id!: string;
}

class ParcelRepo extends Repo<Parcel> {
  constructor() {
    super(Parcel, { collection: 'parcels', ids: 'given' });
  }
}

@Command()
class BookParcel extends CommandDto {
  @Field('string')
  orderId!: string;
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
  @Field('string')
  orderId!: string;
}

@CommandHandler(NoteTenant)
class NoteTenantHandler implements CommandExecutor<NoteTenant> {
  execute(): void {
    bookedAs.push(entityContext.isolation('tenant'));
  }
}

/** A charge without a signed-in user: the payment service refuses it. */
class ChargeNotAllowedError extends ForbiddenError {}

@Command()
class Charge extends CommandDto {
  @Field('string')
  orderId!: string;
}

@CommandHandler(Charge)
class ChargeHandler implements CommandExecutor<Charge> {
  execute(c: Charge): void {
    if (user === undefined) {
      throw new ChargeNotAllowedError();
    }
    calls.push(`charge ${c.orderId}`);
  }
}

@Command()
class Release extends CommandDto {
  @Field('string')
  orderId!: string;
}

@CommandHandler(Release)
class ReleaseHandler implements CommandExecutor<Release> {
  execute(c: Release): void {
    calls.push(`release ${c.orderId}`);
  }
}

/** The commands the handlers took, in order. */
const calls: string[] = [];
/** The signed-in user of the call; missing in a job, a wake, an event. */
let user: string | undefined;

/** Books a parcel, waits until the shop packed it, then charges the card. */
function defineCharge(waits: boolean): Saga<{ orderId: string }> {
  return sagas.define<{ orderId: string }>({
    fqn: waits ? 'velo.isolated.PackThenCharge' : 'velo.isolated.ChargeAtOnce',
    steps: [
      {
        name: 'book',
        run: (data) => Object.assign(new BookParcel(), { orderId: data.orderId }),
        compensate: (data) => Object.assign(new Release(), { orderId: data.orderId }),
      },
      ...(waits
        ? [
            {
              name: 'packed',
              waitFor: {
                event: 'velo.isolated.packed',
                key: (d: { orderId: string }) => d.orderId,
              },
            },
          ]
        : []),
      { name: 'charge', run: (data) => Object.assign(new Charge(), { orderId: data.orderId }) },
    ],
  });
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
  const lifecycle = testTool.lifecycle([
    BookParcelHandler,
    NoteTenantHandler,
    ChargeHandler,
    ReleaseHandler,
  ] as never[]);
  await lifecycle.start();
  try {
    await work();
  } finally {
    await lifecycle.stop();
  }
}

beforeAll(async () => {
  await MemoryRecordStore.create().attach().connect();
  entityContext.use({
    client: () => 'rental',
    user: () => user,
    isolation: { tenant: () => tenant },
  });
  parcels = new ParcelRepo();
});

afterEach(() => {
  commands.$testReset();
  sagas.$testReset();
  bookedAs.length = 0;
  calls.length = 0;
  tenant = undefined;
  user = undefined;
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

  test('[saga-t57] a run of tenant A is never found, retried or closed by tenant B, nor answered for its id', async () => {
    const saga = defineBook();
    await withHandlers(async () => {
      tenant = 'velo';
      const run = await saga.start({ orderId: 'o4' }, { id: 'book-o4' });
      assert.equal((await saga.find(run.id))?.status, 'completed');
      // The abuse case: a call of another company reads or moves the run by its id.
      tenant = 'bike-co';
      assert.equal(await saga.find(run.id), undefined);
      await assert.rejects(sagas.close(run.id), RecordNotFoundError);
      await assert.rejects(sagas.retryCompensation(run.id), RecordNotFoundError);
      const taken = await testTool.rejectionOf(saga.start({ orderId: 'o4' }, { id: 'book-o4' }));
      assert.ok(taken instanceof DeveloperError);
      assert.equal(taken.code, 'leyyo.flow.saga.id-taken');
      // Only that the id is taken: neither the run nor its saga of the other company.
      testMatch.same(Object.keys(taken.params).sort(), ['$code', 'fix', 'hint', 'id', 'saga']);
      assert.equal(taken.params['saga'], FQN);
      // A call without a tenant (a job, the system) finds it.
      tenant = undefined;
      assert.equal((await saga.find(run.id))?.status, 'completed');
    });
  });

  test('[saga-t58] a run resumed without its caller whose step is refused as not authorized stops and undoes nothing', async () => {
    const saga = defineCharge(true);
    await withHandlers(async () => {
      tenant = 'velo';
      user = 'mina';
      const run = await saga.start({ orderId: 'o5' }, { id: 'charge-o5' });
      assert.equal(run.status, 'waiting');
      // The abuse case: the event comes in a job, where no user is; the payment service says 403.
      tenant = undefined;
      user = undefined;
      assert.equal(await sagas.signal('velo.isolated.packed', 'o5'), 1);
      const stopped = await saga.find(run.id);
      testMatch.like(stopped, {
        status: 'failed',
        // The refused step did nothing: the last one done is where a compensation starts.
        step: 1,
        error: { step: 'charge' },
      });
      assert.equal(stopped?.compensationError, undefined);
      // The booking the user was allowed to make is never released for it.
      testMatch.same(calls, []);
      // A person looks at it and undoes it with their own rights.
      tenant = 'velo';
      user = 'ops-1';
      const undone = await sagas.retryCompensation(run.id);
      assert.equal(undone.status, 'compensated');
      testMatch.same(calls, ['release o5']);
    });
  });

  test('[saga-t59] a step refused as not authorized in the call that started the run is undone as before', async () => {
    const saga = defineCharge(false);
    await withHandlers(async () => {
      tenant = 'velo';
      const run = await saga.start({ orderId: 'o6' });
      assert.equal(run.status, 'compensated');
      testMatch.same(calls, ['release o6']);
    });
  });
});
