import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** An operation for a failed run was asked of a run that is not `failed` (or already closed). */
@ErrorDef(FQN, { message: 'The run {{id}} of the saga {{saga}} is {{status}}, not failed' })
export class SagaRunNotFailedError extends ConflictError {}
