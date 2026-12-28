import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** An expression failed on its values (a type that does not fit, a missing function). */
@ErrorDef(FQN, { message: 'The expression failed at {{position}}: {{reason}}' })
export class ExpressionFailedError extends UnprocessableContentError {}
