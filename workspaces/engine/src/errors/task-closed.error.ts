import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The task is no longer open: answered, expired or cancelled. */
@ErrorDef(FQN, { message: 'The task {{id}} is {{status}}' })
export class TaskClosedError extends ConflictError {}
