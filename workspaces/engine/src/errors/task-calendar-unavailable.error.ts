import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The calendars of the application have no calendar of the name, or not in the revision the task
 * keeps. The time of the task is never counted by another one instead.
 */
@ErrorDef(FQN, { message: 'The calendar {{name}} is not available in revision {{revision}}' })
export class TaskCalendarUnavailableError extends BaseError {}
