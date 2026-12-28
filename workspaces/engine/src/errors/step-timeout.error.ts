import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A step did not answer within its connector's `defaults.timeoutMs`, or the engine's `stepTimeoutMs`
 * when the connector gives none; a runtime failure, tried again by its retry. Its work may still finish, so a connector is idempotent by its step key.
 */
@ErrorDef(FQN, { message: 'The step {{step}} took longer than {{timeoutMs}} ms' })
export class StepTimeoutError extends BaseError {}
