import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** A run took more steps than the engine allows (`maxSteps`): a loop that never ends. */
@ErrorDef(FQN, { message: 'The run {{id}} took more than {{maxSteps}} steps' })
export class RunStepLimitError extends BaseError {}
