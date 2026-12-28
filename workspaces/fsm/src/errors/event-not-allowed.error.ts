import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The event has no move from the state the document is in. */
@ErrorDef(FQN, { message: 'The machine {{machine}} has no move for {{event}} from {{from}}' })
export class EventNotAllowedError extends ConflictError {}
