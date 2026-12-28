import { ForbiddenError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The person is not among the assignees of the task, or another one claimed it. */
@ErrorDef(FQN, { message: 'The task {{id}} is not assigned to {{user}}' })
export class TaskNotAssignedError extends ForbiddenError {}
