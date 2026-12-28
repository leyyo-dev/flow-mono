import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A run came to its end while a `Merge` of mode `all` still waited for a branch: one an `If` or a
 * `Switch` did not choose, one that left by another port, or one that came fewer times than the
 * others. The nodes after the merge never ran, so the run is not completed.
 */
@ErrorDef(FQN, {
  message:
    'The merge {{node}} of the run {{id}} still waits for {{missing}}; no step is left that leads there',
})
export class MergeIncompleteError extends BaseError {}
