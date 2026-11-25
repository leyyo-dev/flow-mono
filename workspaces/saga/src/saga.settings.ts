import { Field, Settings } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * How runs of sagas are driven and taken over; changeable while it runs:
 * `{ "leyyo.flow.saga.SagaSettings": { "leaseMs": 120000 } }`.
 */
@Settings(FQN)
export class SagaSettings {
  /**
   * The wait between two rounds of the recovery (`SagaHost`), in milliseconds: a round finds the
   * runs whose lease ran out and drives them on.
   */
  @Field('leyyo.core.Integer') intervalMs = 10_000;
  /**
   * How long a driver holds a run, in milliseconds; renewed before every try of a step. Longer than
   * any step takes (its `timeoutMs`): a run whose lease ran out is taken over by another pod, which
   * runs the step again.
   */
  @Field('leyyo.core.Integer') leaseMs = 60_000;
  /** The runs a recovery round takes at most; 1 to 100. */
  @Field('leyyo.core.Integer') batchSize = 50;
  /** The tries after the first one of a step that fails at runtime, when the step sets no `retry`. */
  @Field('leyyo.core.Integer') retryTimes = 3;
  /** The first wait before a step is tried again, in milliseconds; it doubles with every try. */
  @Field('leyyo.core.Integer') retryDelayMs = 200;
  /** The longest wait before a step is tried again, in milliseconds. */
  @Field('leyyo.core.Integer') retryMaxDelayMs = 10_000;
}
