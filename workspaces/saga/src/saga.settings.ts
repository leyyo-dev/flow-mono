import { Field, Settings } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/**
 * How runs of sagas are driven and taken over; changeable while it runs:
 * `{ "leyyo.flow.saga.SagaSettings": { "leaseMs": 120000 } }`.
 */
@Settings(FQN)
export class SagaSettings {
  /**
   * How long a driver holds a run, in milliseconds; renewed before every try of a step and every
   * third of it while the step runs. A run whose lease ran out (its pod died) is taken over by
   * another pod, which runs the step again.
   */
  @Field('leyyo.core.Integer')
  leaseMs = 60_000;
  /**
   * How often a run may be taken over from a dead driver without a step written meanwhile; past it
   * the run is undone with `SagaTakeOverLimitError`, a run being undone ends `failed`.
   */
  @Field('leyyo.core.Integer')
  maxTakeOvers = 3;
  /** The runs a recovery round takes at most; 1 to 100. */
  @Field('leyyo.core.Integer')
  batchSize = 50;
  /** The tries after the first one of a step that fails at runtime, when the step sets no `retry`. */
  @Field('leyyo.core.Integer')
  retryTimes = 3;
  /** The first wait before a step is tried again, in milliseconds; it doubles with every try. */
  @Field('leyyo.core.Integer')
  retryDelayMs = 200;
  /** The longest wait before a step is tried again, in milliseconds. */
  @Field('leyyo.core.Integer')
  retryMaxDelayMs = 10_000;
  /**
   * How long a reply of a queued command that came before its run waited is kept for the run, in
   * milliseconds; one no run took by then (a job no saga waits for) is dropped by the recovery.
   */
  @Field('leyyo.core.Integer')
  replyKeepMs = 7 * 86_400_000;
}
