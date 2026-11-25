import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, packageGuard, type DeveloperError } from '@leyyo/core';
import { entityMachines } from '@leyyo/flow-entity';
import { stateMachines } from '@leyyo/flow-fsm';

describe('the package', () => {
  test('[flow-t59] is registered once, and a machine name is bound once', () => {
    assert.equal(packageGuard.has('@leyyo/flow-entity'), true);
    const machine = stateMachines.define<'a' | 'b', { id: string; state: string }>()({
      name: defineNamespace('velo.test').of('Once'),
      states: ['a', 'b'],
      initial: 'a',
      transitions: { a: { b: true } },
    });
    class Thing {
      id = '';
    }
    entityMachines.bind(machine, { entity: Thing, field: 'state' });
    assert.throws(
      () => entityMachines.bind(machine, { entity: Thing, field: 'state' }),
      (e: unknown) => (e as DeveloperError).code === 'leyyo.flow.entity.duplicate',
    );
    entityMachines.$testReset();
  });
});
