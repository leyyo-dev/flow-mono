import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The person answered the task already; a task is answered once per person. */
@ErrorDef(FQN, { message: '{{user}} answered the task {{id}} already' })
export class TaskAnsweredError extends ConflictError {}
