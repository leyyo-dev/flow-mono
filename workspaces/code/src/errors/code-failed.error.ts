import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The code of a blueprint threw, or answered a value JSON cannot keep. */
@ErrorDef(FQN, { message: 'The code failed with {{name}}: {{reason}}' })
export class CodeFailedError extends UnprocessableContentError {}
