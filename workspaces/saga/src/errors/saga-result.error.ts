import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * What the command of a step answered cannot be kept in the run: no JSON (a `BigInt`, a circle), or
 * a value the store refuses. The command did its work, so it is never sent again for it: the step
 * is undone with the ones before.
 */
@ErrorDef(FQN, {
  message: 'The result of the step {{step}} of the saga {{saga}} cannot be kept: {{reason}}',
})
export class SagaResultError extends BaseError {}
