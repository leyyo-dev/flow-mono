import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * No run waits for the reply yet: its run has not reached the wait, or Temporal's visibility has
 * not caught up. A runtime failure, so the reply queue tries the reply again.
 */
@ErrorDef(FQN, { message: 'No run waits for the reply of the job {{jobId}} yet' })
export class ReplyNotTakenError extends ServiceUnavailableError {}
