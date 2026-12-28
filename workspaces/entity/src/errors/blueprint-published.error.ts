import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** A draft was saved over a version that is published or archived; such a version never changes. */
@ErrorDef(FQN, { message: 'The flow {{flow}} is {{status}}; save a new version instead' })
export class BlueprintPublishedError extends ConflictError {}
