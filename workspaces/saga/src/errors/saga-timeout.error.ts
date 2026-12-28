import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** A run took longer than its saga's `timeoutMs`; its completed steps are undone. */
@ErrorDef(FQN, { message: 'The saga {{saga}} took longer than {{timeoutMs}} ms' })
export class SagaTimeoutError extends BaseError {}
