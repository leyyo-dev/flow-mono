import { NotFoundError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** No task has the id. */
@ErrorDef(FQN, { message: 'The task {{id}} does not exist' })
export class TaskNotFoundError extends NotFoundError {}
