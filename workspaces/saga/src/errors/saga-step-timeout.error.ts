import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A step of a saga (or its compensation) did not answer within its `timeoutMs`. A runtime failure:
 * the step is tried again with its retry options. Its command may still finish later, so the
 * handler of a step is idempotent by the step's key.
 */
@ErrorDef(FQN, {
  message: 'The step {{step}} of the saga {{saga}} took longer than {{timeoutMs}} ms',
})
export class SagaStepTimeoutError extends BaseError {}
