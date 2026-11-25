import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { packageGuard, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/flow-fsm';

describe('one copy per process', () => {
  test('[flow-t1] the package is registered once', () => {
    assert.equal(packageGuard.has('@leyyo/flow-fsm'), true);
  });

  test('[flow-t2] importing the package again throws a duplicate-package error with its name', async () => {
    vi.resetModules();
    packageGuard.$testReset('@leyyo/core');
    const error = await testTool.rejectionOf(import('@leyyo/flow-fsm'));
    assert.equal((error as DeveloperError).code, 'leyyo.core.package.duplicate');
    assert.equal((error as DeveloperError).params['packageName'], '@leyyo/flow-fsm');
  });
});
