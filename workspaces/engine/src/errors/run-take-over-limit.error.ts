import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The recovery took over a run more often than the engine allows (`maxTakeOvers`) without a step
 * written meanwhile: a step that kills its process.
 */
@ErrorDef(FQN, { message: 'The run {{id}} was taken over more than {{maxTakeOvers}} times' })
export class RunTakeOverLimitError extends BaseError {}
