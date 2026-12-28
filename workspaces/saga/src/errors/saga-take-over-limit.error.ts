import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The recovery took a run over more often than `SagaSettings.maxTakeOvers` allows without a step
 * written meanwhile: a step that ends its process. A running run is undone with it, that step too;
 * a run being undone ends `failed`.
 */
@ErrorDef(FQN, {
  message: 'The run {{id}} of the saga {{saga}} was taken over more than {{maxTakeOvers}} times',
})
export class SagaTakeOverLimitError extends BaseError {}
