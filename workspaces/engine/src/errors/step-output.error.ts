import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * What a step answered cannot be kept in the run: no JSON (a `BigInt`, a circle), or a value the
 * store refuses. The step did its work, so it is not run again for it: it leaves by `error`, or the
 * run fails.
 */
@ErrorDef(FQN, { message: 'The output of the step {{step}} cannot be kept: {{reason}}' })
export class StepOutputError extends BaseError {}
