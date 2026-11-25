import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { packageGuard } from '@leyyo/core';
import '@leyyo/flow-engine';

describe('one copy per process', () => {
  test('[flow-t69] the package is registered once', () => {
    assert.equal(packageGuard.has('@leyyo/flow-engine'), true);
  });
});
