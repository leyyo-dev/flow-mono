import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * Temporal closed the workflow of a run without its end (terminated, cancelled, timed out): the
 * run as it was then, kept as its `error`.
 */
@ErrorDef(FQN, { message: 'Temporal closed the workflow {{id}}: {{status}}' })
export class WorkflowClosedError extends ConflictError {}
