import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The transition exists, but its guard said no for this document and payload. */
@ErrorDef(FQN, {
  message:
    'The guard {{guard}} of the machine {{machine}} refused the move from {{from}} to {{to}}',
})
export class TransitionRefusedError extends ConflictError {}
