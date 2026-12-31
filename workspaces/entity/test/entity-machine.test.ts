import { afterEach, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, Field } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { delayedJobs, type DelayedJobFinished } from '@leyyo/delayed';
import {
  Entity,
  entityContext,
  Repo,
  RevisionConflictError,
  type OutboxEvent,
} from '@leyyo/entity';
import { recordStores } from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { entityMachines, StateChangeDeniedError, type EntityMachine } from '@leyyo/flow-entity';
import { IsState, stateMachines, TransitionRefusedError } from '@leyyo/flow-fsm';

// The rental e-bike fleet of Velo: a bike reserved for a customer waits two hours for its pick-up.
type BikeState = 'available' | 'reserved' | 'rented' | 'in-repair';

const FQN = defineNamespace('velo.rental');

@Entity(FQN)
class RentalBike {
  @Field('leyyo.core.PlainText')
  id!: string;
  @Field('leyyo.core.PlainText')
  state!: BikeState;
  @Field('number')
  batteryPercent!: number;
  @Field('unknown')
  customer?: string;
  @Field('unknown')
  isLapsed?: boolean;
}

const bikeMachine = stateMachines.define<BikeState, RentalBike>()({
  name: FQN.of('BikeState'),
  states: ['available', 'reserved', 'rented', 'in-repair'],
  initial: 'available',
  guards: { isCharged: ({ doc }) => doc.batteryPercent >= 20 },
  actions: {
    reserve: ({ doc, payload }) => {
      doc.customer = (payload as { customer: string }).customer;
    },
    release: ({ doc }) => {
      delete doc.customer;
      doc.isLapsed = true;
    },
  },
  transitions: {
    available: { reserved: { guard: 'isCharged', action: 'reserve' }, 'in-repair': true },
    reserved: { rented: true, available: { action: 'release' } },
    rented: { available: true },
    'in-repair': { available: true },
  },
  events: { 'pick-up': { reserved: 'rented' } },
  timeouts: {
    reserved: { after: 'PT2H', to: 'available', trigger: 'velo.rental.reservation-lapsed' },
  },
});

let bikes: EntityMachine<BikeState, RentalBike>;
let count = 0;
const finished: DelayedJobFinished[] = [];

class RentalBikeRepo extends Repo<RentalBike> {
  constructor() {
    super(RentalBike, { collection: 'rental_bikes', ids: 'given' });
  }

  protected override beforeUpdate(next: RentalBike, current: RentalBike): Promise<void> {
    bikes.checkUpdate(next, current);
    return Promise.resolve();
  }
}
let repo: RentalBikeRepo;

/** A new bike, available, with the charge given. */
const bike = (batteryPercent = 80): Promise<RentalBike> => {
  count++;
  return bikes.create({ id: `bike-${String(count)}`, batteryPercent });
};

/** The events waiting in the outbox that the machine wrote. */
async function events(): Promise<OutboxEvent[]> {
  const records = await recordStores
    .get()
    .collection('leyyo_broker_outbox')
    .find({ orderBy: [{ path: 'createdAt', direction: 'asc' }], isConsistent: true });
  return records
    .map((r) => r.value as unknown as OutboxEvent)
    .filter((e) => !e.topic.includes('.record-'));
}

/** Runs the delayed jobs due in three hours and waits for them to finish. */
async function threeHoursLater(): Promise<void> {
  await delayedJobs.runDue(new Date(Date.now() + 3 * 3_600_000));
  for (let index = 0; index < 50 && finished.length === 0; index++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeAll(async () => {
  await MemoryRecordStore.create().attach().connect();
  entityContext.use({ client: () => 'rental-app', user: () => 'mina' });
  repo = new RentalBikeRepo();
});

beforeEach(() => {
  bikes = entityMachines.bind(bikeMachine, { entity: RentalBike, field: 'state' });
  delayedJobs.attachMemory();
  delayedJobs.hook({ finished: (e) => void finished.push(e) });
});

afterEach(async () => {
  entityMachines.$testReset();
  delayedJobs.$testReset();
  finished.length = 0;
  const outbox = recordStores.get().collection('leyyo_broker_outbox');
  for (const r of await outbox.find({ isConsistent: true })) {
    await outbox.remove(r.key);
  }
});

describe('moves', () => {
  test('[flow-t60] create puts the record in the initial state', async () => {
    const created = await bike();
    assert.equal(created.state, 'available');
    assert.equal((await repo.get(created.id)).state, 'available');
  });

  test('[flow-t61] move saves the action and the state with the moved event in the outbox', async () => {
    const created = await bike();
    const moved = await bikes.move(created.id, { to: 'reserved', payload: { customer: 'Aiko' } });
    assert.deepEqual([moved.state, moved.customer], ['reserved', 'Aiko']);
    const [event] = await events();
    assert.equal(event?.topic, 'velo.rental.bike-state.moved');
    assert.deepEqual(event.data, { id: created.id, from: 'available', to: 'reserved' });
    const refused = await testTool.rejectionOf(
      bikes.move((await bike(5)).id, { to: 'reserved', payload: { customer: 'Lior' } }),
    );
    assert.ok(refused instanceof TransitionRefusedError);
  });

  test('[flow-t284] create, move and send give the stored record, its system fields typed', async () => {
    const created = await bikes.create({ id: 'b-typed', batteryPercent: 90 });
    const moved = await bikes.move(created.id, { to: 'reserved', payload: { customer: 'Aiko' } });
    // Typed as numbers and strings without a cast (StoredRecord), which `npm run x:type` checks.
    const revisions: number[] = [created._revision, moved._revision];
    const updatedAt: string = moved.updatedAt;
    assert.deepEqual(revisions, [1, 2]);
    assert.ok(Date.parse(updatedAt) > 0);
  });

  test('[flow-t62] send moves by the event name, which the event carries', async () => {
    const created = await bike();
    await bikes.move(created.id, { to: 'reserved', payload: { customer: 'Aiko' } });
    const rented = await bikes.send(created.id, { event: 'pick-up' });
    assert.equal(rented.state, 'rented');
    // Found by its move, not by its place: the two events may share a millisecond of `createdAt`,
    // and no order is promised among equal order values.
    const sent = (await events())
      .map((e) => e.data)
      .filter((d) => (d as { to?: string }).to === 'rented');
    assert.deepEqual(sent, [{ id: created.id, from: 'reserved', to: 'rented', event: 'pick-up' }]);
  });

  test('[flow-t63] a plain update of the state field is refused; other fields still change', async () => {
    const created = await bike();
    const error = await testTool.rejectionOf(repo.update(created.id, { state: 'rented' }));
    assert.ok(error instanceof StateChangeDeniedError);
    const charged = await repo.update(created.id, { batteryPercent: 100 });
    assert.deepEqual([charged.state, charged.batteryPercent], ['available', 100]);
  });
});

describe('timeouts', () => {
  test('[flow-t64] the timeout of a state makes its move with its action and sends its trigger', async () => {
    const created = await bike();
    await bikes.move(created.id, { to: 'reserved', payload: { customer: 'Aiko' } });
    await threeHoursLater();
    const lapsed = await repo.get(created.id);
    assert.deepEqual(
      [lapsed.state, lapsed.customer, lapsed.isLapsed],
      ['available', undefined, true],
    );
    // Found by their content, not by their place: the two events of the timeout share a
    // millisecond of `createdAt`, and no order is promised among equal order values.
    const topics = (await events()).map((e) => [e.topic, e.data]);
    assert.deepEqual(
      topics.filter(([, data]) => (data as { cause?: string }).cause === 'timeout'),
      [
        [
          'velo.rental.bike-state.moved',
          { id: created.id, from: 'reserved', to: 'available', cause: 'timeout' },
        ],
      ],
    );
    assert.deepEqual(
      topics.filter(([topic]) => topic === 'velo.rental.reservation-lapsed'),
      [['velo.rental.reservation-lapsed', { id: created.id, state: 'reserved' }]],
    );
  });

  test('[flow-t65] the timeout of a record that moved on is skipped and changes nothing', async () => {
    const created = await bike();
    await bikes.move(created.id, { to: 'reserved', payload: { customer: 'Aiko' } });
    await bikes.send(created.id, { event: 'pick-up' });
    await threeHoursLater();
    assert.equal((await repo.get(created.id)).state, 'rented');
    assert.deepEqual(
      finished.map((e) => [e.outcome, e.reason]),
      [['skipped', 'record-moved-on']],
    );
  });

  test('[flow-t82] a move whose write fails keeps the timeout of the state the record is in', async () => {
    const timed = bikeMachine.extend()({
      name: FQN.of('TimedBikeState'),
      timeouts: { rented: { after: 'P1D', to: 'available' } },
    });
    entityMachines.$testReset();
    bikes = entityMachines.bind(timed, { entity: RentalBike, field: 'state' });
    const created = await bike();
    const reserved = await bikes.move(created.id, {
      to: 'reserved',
      payload: { customer: 'Aiko' },
    });
    await repo.update(created.id, { batteryPercent: 90 });
    const stale = await testTool.rejectionOf(
      bikes.move(created.id, { to: 'rented', revision: reserved._revision }),
    );
    assert.ok(stale instanceof RevisionConflictError);
    await threeHoursLater();
    assert.equal((await repo.get(created.id)).state, 'available');
  });
});

describe('the field of the machine', () => {
  test('[flow-t220] bind takes the machine its field names with @IsState and refuses another', () => {
    @Entity(FQN)
    class DockedBike {
      @Field('leyyo.core.PlainText')
      id!: string;
      @IsState(() => dockMachine)
      @Field('leyyo.core.PlainText')
      state!: 'docked' | 'out';
    }
    const dockMachine = stateMachines.define<'docked' | 'out', DockedBike>()({
      name: FQN.of('DockState'),
      states: ['docked', 'out'],
      initial: 'docked',
      transitions: { docked: { out: true }, out: { docked: true } },
    });
    assert.equal(
      entityMachines.bind(dockMachine, { entity: DockedBike, field: 'state' }).machine,
      dockMachine,
    );
    entityMachines.$testReset();
    const error = testTool.errorOf(() =>
      entityMachines.bind(bikeMachine, {
        entity: DockedBike,
        field: 'state',
      }),
    );
    assert.equal((error as { code?: unknown }).code, 'leyyo.flow.entity.other-machine');
    assert.deepEqual(
      (error as { params?: Record<string, unknown> }).params?.['declared'],
      'velo.rental.DockState',
    );
  });
});
