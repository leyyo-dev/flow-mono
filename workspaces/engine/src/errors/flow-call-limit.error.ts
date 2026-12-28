import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The runs called below one root run reached `maxCalledRuns`: flows that call each other again and
 * again, each more than once.
 */
@ErrorDef(FQN, { message: 'The runs called below the run {{id}} reached {{maxCalledRuns}}' })
export class FlowCallLimitError extends BaseError {}
