import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** Another write of the run came first; this one is left out. */
@ErrorDef(FQN, { message: 'The run {{id}} changed since revision {{revision}}' })
export class RunChangedError extends ConflictError {}
