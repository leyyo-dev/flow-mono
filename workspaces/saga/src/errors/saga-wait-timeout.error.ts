import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** A waiting step's event did not come within its `timeoutMs`; the completed steps are undone. */
@ErrorDef(FQN, {
  message: 'The step {{step}} of the saga {{saga}} waited longer than {{timeoutMs}} ms',
})
export class SagaWaitTimeoutError extends BaseError {}
