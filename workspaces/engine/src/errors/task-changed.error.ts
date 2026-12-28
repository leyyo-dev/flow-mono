import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** Another write of the task came first; read it again. */
@ErrorDef(FQN, { message: 'The task {{id}} changed since revision {{revision}}' })
export class TaskChangedError extends ConflictError {}
