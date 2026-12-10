import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { checkRule, Field, fieldsOf, Fqn, type DeveloperError } from '@leyyo/core';
import { testTool, testMatch } from '@leyyo/core/testing';
import { IsState, stateMachines } from '@leyyo/flow-fsm';

// The e-bikes of Velo's fleet: a bike is available, reserved or rented.
type BikeState = 'available' | 'reserved' | 'rented';

@Fqn('velo.fleet.Bike')
class BikeDto {
  @Field('leyyo.core.PlainText')
  id!: string;
  // A function: the machine is typed with the class, so it is defined after it.
  @IsState(() => bikeMachine)
  @Field('leyyo.core.PlainText')
  state!: BikeState;
  @Field('number')
  batteryPercent!: number;
}

const bikeMachine = stateMachines.define<BikeState, BikeDto>()({
  name: 'velo.fleet.BikeState',
  states: ['available', 'reserved', 'rented'],
  initial: 'available',
  guards: { isCharged: ({ doc }) => doc.batteryPercent >= 20 },
  actions: { reserve: () => undefined },
  transitions: {
    available: { reserved: { guard: 'isCharged', action: 'reserve' } },
    reserved: { rented: true, available: true },
    rented: { available: true },
  },
  events: { 'pick-up': { reserved: 'rented' } },
  timeouts: { reserved: { after: 'PT2H', to: 'available' } },
});

/** The `IsState` rule of `BikeDto.state`. */
const rule = () => {
  const found = fieldsOf(BikeDto)
    .find((f) => f.name === 'state')
    ?.validators.find((v) => v.spec.fqn === 'leyyo.flow.fsm.IsState');
  assert.ok(found !== undefined);
  return found;
};

/** What a named property of the rule gives on `BikeDto.state`. */
const propertyOf = (name: string): unknown => {
  const { spec, options, scope } = rule();
  return spec.properties?.[name]?.(options, {
    direction: 'input',
    owner: BikeDto,
    field: 'state',
    scope,
    node: { kind: 'ref', name: 'leyyo.core.PlainText', args: [] },
  });
};

describe('IsState', () => {
  test('[flow-t217] tells the documents the states, the machine name and the machine by name only', () => {
    assert.deepEqual(propertyOf('json-schema'), {
      enum: ['available', 'reserved', 'rented'],
      'x-leyyo': { stateMachine: 'velo.fleet.BikeState' },
    });
    const { name: _name, ...definition } = bikeMachine.toJSON();
    assert.equal(_name, 'velo.fleet.BikeState');
    assert.deepEqual(propertyOf('state-machine'), { name: 'velo.fleet.BikeState', definition });
    testMatch.like(definition, {
      transitions: { available: { reserved: { guard: 'isCharged', action: 'reserve' } } },
    });
  });

  test('[flow-t218] checks that the value is a state of the machine; findByField gives the machine', () => {
    const isBikeState = IsState(() => bikeMachine);
    assert.deepEqual(checkRule(isBikeState, 'reserved'), []);
    const [violation] = checkRule(isBikeState, 'stolen');
    testMatch.like(violation, { params: { machine: 'velo.fleet.BikeState' } });
    assert.equal(stateMachines.findByField(BikeDto, 'state'), bikeMachine);
    assert.equal(stateMachines.findByField(BikeDto, 'batteryPercent'), undefined);
    assert.equal(stateMachines.findByField(BikeDto, 'missing'), undefined);
  });

  test('[flow-t219] a timeout whose after is a function is written without it, where toJSON refuses', () => {
    const timed = bikeMachine.extend()({
      name: 'velo.fleet.TimedBikeState',
      timeouts: { reserved: { after: () => 'PT1H', to: 'available' } },
    });
    @Fqn('velo.fleet.TimedBike')
    class TimedBikeDto {
      @IsState(timed)
      @Field('leyyo.core.PlainText')
      state!: BikeState;
    }
    const error = testTool.errorOf(() => timed.toJSON());
    assert.equal((error as DeveloperError).code, 'leyyo.flow.fsm.not-serializable');
    const { spec, options, scope } = fieldsOf(TimedBikeDto)[0]?.validators[0] ?? rule();
    const given = spec.properties?.['state-machine']?.(options, {
      direction: 'output',
      owner: TimedBikeDto,
      field: 'state',
      scope,
      node: { kind: 'ref', name: 'leyyo.core.PlainText', args: [] },
    });
    testMatch.like(given, {
      name: 'velo.fleet.TimedBikeState',
      definition: { timeouts: { reserved: { to: 'available' } } },
    });
    const timeouts = (given?.['definition'] as { timeouts: Record<string, object> }).timeouts;
    assert.equal('after' in (timeouts['reserved'] ?? {}), false);
  });
});
