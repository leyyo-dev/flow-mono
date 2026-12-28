import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** A run called a flow deeper than the engine allows (`maxCallDepth`): flows that call each other. */
@ErrorDef(FQN, { message: 'The run {{id}} calls flows deeper than {{maxCallDepth}}' })
export class FlowCallDepthError extends BaseError {}
