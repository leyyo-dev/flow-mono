import { Field, Settings } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/**
 * How the runs of the flows are taken over; changeable while it runs:
 * `{ "leyyo.flow.FlowSettings": { "intervalMs": 5000 } }`.
 */
@Settings(FQN)
export class FlowSettings {
  /**
   * The wait between two rounds of the recovery (`FlowHost`), in milliseconds: a round asks every
   * registered recovery to take over the runs whose owner died.
   */
  @Field('leyyo.core.Integer')
  intervalMs = 10_000;
}
