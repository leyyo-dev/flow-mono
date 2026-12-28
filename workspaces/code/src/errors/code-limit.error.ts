import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The code of a blueprint went past its time, memory or stack limit and was stopped. */
@ErrorDef(FQN, { message: 'The code was stopped at its {{limit}} limit' })
export class CodeLimitError extends UnprocessableContentError {}
