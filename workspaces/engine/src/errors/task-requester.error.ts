import { ForbiddenError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The person who asked for the task may not answer it (four eyes). */
@ErrorDef(FQN, { message: '{{user}} asked for the task {{id}} and may not answer it' })
export class TaskRequesterError extends ForbiddenError {}
