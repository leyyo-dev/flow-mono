import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The machine has no transition from the state to the target: the target is not one of its
 * states, the document is in a state the machine does not know, or the matrix has no such edge.
 */
@ErrorDef(FQN, { message: 'The machine {{machine}} cannot go from {{from}} to {{to}}' })
export class TransitionNotAllowedError extends ConflictError {}
