import { test } from 'vitest';
import { testMatch } from '@leyyo/core/testing';

/**
 * Two pods that open at once on a new store, both creating the collections and their indexes:
 * both open (PostgreSQL fails the second `CREATE TABLE IF NOT EXISTS` on its catalog while the
 * first runs; `applySchema` tries again). `race` gives how the two opens ended.
 */
export function schemaRaceTest(
  name: string,
  race: () => Promise<readonly PromiseSettledResult<void>[]>,
): void {
  test(`[flow-t250] on ${name}: two pods that open at once on a new store both create the collections and open`, async () => {
    testMatch.same(
      (await race()).map((r) => r.status),
      ['fulfilled', 'fulfilled'],
    );
  });
}
