import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  EventNotAllowedError,
  stateMachines,
  TransitionNotAllowedError,
  TransitionRefusedError,
  type StateMachineJson,
} from '@leyyo/flow-fsm';

// The rental e-bike fleet of Velo: a bike is available, rented, in repair or retired.
const ITEMS = ['available', 'rented', 'in-repair', 'retired'] as const;
type BikeState = (typeof ITEMS)[number];
const BikeStateItems: readonly [BikeState, ...BikeState[]] = ITEMS;

interface RentalBike {
  id: string;
  batteryPercent: number;
  rentals: { customer: string }[];
}

const log: string[] = [];

const bikeMachine = stateMachines.define<BikeState, RentalBike>()({
  name: 'velo.rental.BikeState',
  states: BikeStateItems,
  initial: 'available',
  guards: {
    isCharged: ({ doc }) => doc.batteryPercent >= 20,
  },
  actions: {
    addRental: ({ doc, payload }) => {
      doc.rentals.push({ customer: (payload as { customer: string }).customer });
    },
    charge: ({ doc }) => {
      doc.batteryPercent = 100;
    },
  },
  hooks: {
    audit: ({ from, to, doc }) => {
      log.push(`audit ${doc.id} ${from}->${to}`);
    },
    note: ({ to }) => {
      log.push(`note ${to}`);
    },
  },
  defaults: { before: 'audit', after: 'audit' },
  transitions: {
    available: {
      rented: { guard: 'isCharged', action: 'addRental', before: 'note', after: 'note' },
      'in-repair': true,
      retired: true,
    },
    rented: { available: true },
    'in-repair': { available: { action: 'charge' } },
  },
});

const bike = (): RentalBike => ({ id: 'velo-ebike-17', batteryPercent: 80, rentals: [] });

describe('transition', () => {
  test('[flow-t3] runs the guard, the hooks in order and the action on a copy', async () => {
    log.length = 0;
    const doc = bike();
    const result = await bikeMachine.transition({
      from: 'available',
      to: 'rented',
      doc,
      payload: { customer: 'Aiko Tanaka' },
    });
    assert.deepEqual(result, {
      from: 'available',
      to: 'rented',
      doc: { ...bike(), rentals: [{ customer: 'Aiko Tanaka' }] },
    });
    assert.deepEqual(doc, bike());
    assert.deepEqual(log, [
      'audit velo-ebike-17 available->rented',
      'note rented',
      'note rented',
      'audit velo-ebike-17 available->rented',
    ]);
  });

  test('[flow-t4] a move the matrix lacks throws TransitionNotAllowedError', async () => {
    const error = await testTool.rejectionOf(
      bikeMachine.transition({ from: 'retired', to: 'available', doc: bike() }),
    );
    assert.ok(error instanceof TransitionNotAllowedError);
    assert.equal(error.params['machine'], 'velo.rental.BikeState');
  });

  test('[flow-t5] a state the machine does not know, read from a store, is not allowed', async () => {
    const error = await testTool.rejectionOf(
      bikeMachine.transition({ from: 'stolen' as BikeState, to: 'available', doc: bike() }),
    );
    assert.ok(error instanceof TransitionNotAllowedError);
  });

  test('[flow-t6] a guard that says no throws TransitionRefusedError with the guard', async () => {
    const error = await testTool.rejectionOf(
      bikeMachine.transition({
        from: 'available',
        to: 'rented',
        doc: { ...bike(), batteryPercent: 5 },
      }),
    );
    assert.ok(error instanceof TransitionRefusedError);
    assert.equal(error.params['guard'], 'isCharged');
  });

  test('[flow-t7] an action that throws leaves the input document as it was', async () => {
    const failing = stateMachines.define<BikeState, RentalBike>()({
      name: 'velo.rental.Failing',
      states: BikeStateItems,
      initial: 'available',
      actions: {
        halfDone: ({ doc }) => {
          doc.batteryPercent = 0;
          throw new TypeError('the charger is offline');
        },
      },
      transitions: { available: { 'in-repair': { action: 'halfDone' } } },
    });
    const doc = bike();
    const error = await testTool.rejectionOf(
      failing.transition({ from: 'available', to: 'in-repair', doc }),
    );
    assert.ok(error instanceof TypeError);
    assert.deepEqual(doc, bike());
  });
});

describe('questions', () => {
  test('[flow-t8] listTargets ignores guards, listAllowed and isAllowed ask them', async () => {
    const low = { ...bike(), batteryPercent: 5 };
    assert.deepEqual(bikeMachine.listTargets('available'), ['rented', 'in-repair', 'retired']);
    assert.deepEqual(bikeMachine.listTargets('retired'), []);
    assert.deepEqual(await bikeMachine.listAllowed('available', low), ['in-repair', 'retired']);
    assert.equal(await bikeMachine.isAllowed({ from: 'available', to: 'rented', doc: low }), false);
    assert.equal(
      await bikeMachine.isAllowed({ from: 'available', to: 'rented', doc: bike() }),
      true,
    );
  });
});

describe('define', () => {
  test('[flow-t9] a move to a missing function is a developer error', () => {
    assert.throws(
      () =>
        stateMachines.define<BikeState, RentalBike>()({
          name: 'velo.rental.Broken',
          states: BikeStateItems,
          initial: 'available',
          // @ts-expect-error the guard does not exist
          transitions: { available: { rented: { guard: 'isCharged' } } },
        }),
      (e: unknown) => (e as DeveloperError).code === 'leyyo.flow.fsm.invalid-machine',
    );
  });

  test('[flow-t10] a repeated state and a move to itself are developer errors', () => {
    assert.throws(
      () =>
        stateMachines.define<'a' | 'b', object>()({
          name: 'velo.test.Twice',
          states: ['a', 'b', 'a'],
          initial: 'a',
          transitions: {},
        }),
      (e: unknown) => (e as DeveloperError).params['problem'] === 'the state a is given twice',
    );
    assert.throws(
      () =>
        stateMachines.define<'a' | 'b', object>()({
          name: 'velo.test.Self',
          states: ['a', 'b'],
          initial: 'a',
          // @ts-expect-error a state never moves to itself
          transitions: { a: { a: true } },
        }),
      (e: unknown) => (e as DeveloperError).params['problem'] === 'the state a moves to itself',
    );
  });
});

describe('extend', () => {
  interface ShopBike extends RentalBike {
    priceEur: number;
  }

  const shopMachine = bikeMachine.extend<ShopBike>()({
    name: 'velo.shop.BikeState',
    states: ['for-sale'],
    guards: { hasPrice: ({ doc }) => doc.priceEur > 0 },
    transitions: {
      retired: { 'for-sale': { guard: 'hasPrice' } },
      available: { retired: false },
      'for-sale': { available: true },
    },
  });

  test('[flow-t11] adds states and moves, removes a move with false, keeps the base machine', async () => {
    assert.deepEqual(shopMachine.states, [
      'available',
      'rented',
      'in-repair',
      'retired',
      'for-sale',
    ]);
    assert.deepEqual(shopMachine.listTargets('available'), ['rented', 'in-repair']);
    assert.deepEqual(bikeMachine.listTargets('available'), ['rented', 'in-repair', 'retired']);
    const result = await shopMachine.transition({
      from: 'retired',
      to: 'for-sale',
      doc: { ...bike(), priceEur: 900 },
    });
    assert.equal(result.to, 'for-sale');
  });

  test('[flow-t12] the base functions still run in the extended machine', async () => {
    const result = await shopMachine.transition({
      from: 'in-repair',
      to: 'available',
      doc: { ...bike(), batteryPercent: 10, priceEur: 0 },
    });
    assert.equal(result.doc.batteryPercent, 100);
  });
});

describe('JSON', () => {
  test('[flow-t45] JSON whose defaults are not an object of hook names is a developer error', () => {
    const json = {
      name: 'velo.test.BadDefaults',
      states: ['a', 'b'],
      initial: 'a',
      defaults: 'audit',
      transitions: { a: { b: true } },
    } as unknown as StateMachineJson;
    assert.throws(
      () => stateMachines.fromJson(json),
      (e: unknown) => (e as DeveloperError).params['problem'] === 'defaults is not an object',
    );
  });

  test('[flow-t13] toJSON keeps the spec without functions and fromJson makes it again', async () => {
    const json = JSON.parse(JSON.stringify(bikeMachine)) as StateMachineJson;
    assert.deepEqual(json.transitions['in-repair'], { available: { action: 'charge' } });
    assert.deepEqual(json.transitions['rented'], { available: true });
    assert.deepEqual(json.defaults, { before: 'audit', after: 'audit' });
    const restored = stateMachines.fromJson<BikeState, RentalBike>(json, {
      guards: { isCharged: () => true },
      actions: {
        addRental: () => undefined,
        charge: ({ doc }) => {
          doc.batteryPercent = 99;
        },
      },
      hooks: { audit: () => undefined, note: () => undefined },
    });
    const result = await restored.transition({ from: 'in-repair', to: 'available', doc: bike() });
    assert.equal(result.doc.batteryPercent, 99);
  });

  test('[flow-t14] JSON that names a function the caller did not give is a developer error', () => {
    const json = bikeMachine.toJSON();
    assert.throws(
      () => stateMachines.fromJson<BikeState, RentalBike>(json, {}),
      (e: unknown) => (e as DeveloperError).code === 'leyyo.flow.fsm.invalid-machine',
    );
  });

  test('[flow-t15] JSON with a rule that is not an object or true is a developer error', () => {
    const json = {
      name: 'velo.test.Bad',
      states: ['a', 'b'],
      initial: 'a',
      transitions: { a: { b: 'yes' } },
    } as unknown as StateMachineJson;
    assert.throws(
      () => stateMachines.fromJson(json),
      (e: unknown) =>
        (e as DeveloperError).params['problem'] === 'the move a -> b is neither true nor a rule',
    );
  });
});

describe('events', () => {
  const eventMachine = stateMachines.define<BikeState, RentalBike>()({
    name: 'velo.rental.BikeEvents',
    states: BikeStateItems,
    initial: 'available',
    guards: { isCharged: ({ doc }) => doc.batteryPercent >= 20 },
    actions: {
      charge: ({ doc }) => {
        doc.batteryPercent = 100;
      },
    },
    transitions: {
      available: { rented: { guard: 'isCharged' }, 'in-repair': true },
      rented: { available: true, 'in-repair': true },
      'in-repair': { available: { action: 'charge' } },
    },
    events: {
      rent: { available: 'rented' },
      'report-damage': { available: 'in-repair', rented: 'in-repair' },
      fix: { 'in-repair': 'available' },
    },
  });

  test('[flow-t46] send makes the move of the event from the state, with its guard and action', async () => {
    const fixed = await eventMachine.send({
      event: 'fix',
      from: 'in-repair',
      doc: { ...bike(), batteryPercent: 3 },
    });
    assert.deepEqual([fixed.to, fixed.doc.batteryPercent], ['available', 100]);
    const error = await testTool.rejectionOf(
      eventMachine.send({
        event: 'rent',
        from: 'available',
        doc: { ...bike(), batteryPercent: 5 },
      }),
    );
    assert.ok(error instanceof TransitionRefusedError);
  });

  test('[flow-t47] an event without a move from the state throws EventNotAllowedError', async () => {
    assert.deepEqual(eventMachine.listEvents('available'), ['rent', 'report-damage']);
    assert.deepEqual(eventMachine.listEvents('retired'), []);
    const error = await testTool.rejectionOf(
      eventMachine.send({ event: 'fix', from: 'rented', doc: bike() }),
    );
    assert.ok(error instanceof EventNotAllowedError);
    assert.deepEqual([error.params['event'], error.params['from']], ['fix', 'rented']);
  });

  test('[flow-t48] an event whose move is not in the matrix is a developer error', () => {
    assert.throws(
      () =>
        stateMachines.define<'a' | 'b' | 'c', object>()({
          name: 'velo.test.BadEvent',
          states: ['a', 'b', 'c'],
          initial: 'a',
          transitions: { a: { b: true } },
          events: { go: { a: 'c' } },
        }),
      (e: unknown) =>
        (e as DeveloperError).params['problem'] ===
        'the event go moves a -> c, which is not a move',
    );
  });

  test('[flow-t49] extend adds events and removes the move of one with false', () => {
    const extended = eventMachine.extend()({
      name: 'velo.rental.BikeEventsExtended',
      events: {
        'report-damage': { rented: false },
        retire: { available: 'in-repair' },
      },
    });
    assert.deepEqual(extended.listEvents('rented'), []);
    assert.deepEqual(extended.listEvents('available'), ['rent', 'report-damage', 'retire']);
    assert.deepEqual(eventMachine.listEvents('rented'), ['report-damage']);
  });

  test('[flow-t50] events go into the JSON and come back with fromJson', async () => {
    const json = JSON.parse(JSON.stringify(eventMachine)) as StateMachineJson;
    assert.deepEqual(json.events?.['fix'], { 'in-repair': 'available' });
    const restored = stateMachines.fromJson<BikeState, RentalBike>(json, {
      guards: { isCharged: () => true },
      actions: { charge: () => undefined },
    });
    const result = await restored.send({ event: 'rent', from: 'available', doc: bike() });
    assert.equal(result.to, 'rented');
  });
});
