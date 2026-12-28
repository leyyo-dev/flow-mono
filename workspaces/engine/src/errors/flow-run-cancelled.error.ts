import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** A run was cancelled; the error a caller waiting for it goes on with. */
@ErrorDef(FQN, { message: 'The run {{id}} was cancelled' })
export class FlowRunCancelledError extends ConflictError {}
