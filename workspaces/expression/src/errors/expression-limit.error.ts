import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * An expression was stopped because it passed a limit: `limit` is `time` (it ran too long),
 * `memory` or `size` (its value is too large).
 */
@ErrorDef(FQN, { message: 'The expression was stopped at its {{limit}} limit' })
export class ExpressionLimitError extends UnprocessableContentError {}
