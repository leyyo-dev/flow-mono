import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The state field of a record changed outside its machine (a plain `update`); a state changes only
 * through the moves of the machine, which run its guards and actions.
 */
@ErrorDef(FQN, {
  message: 'The {{field}} of {{entity}} {{id}} changes only through its state machine',
})
export class StateChangeDeniedError extends ConflictError {}
