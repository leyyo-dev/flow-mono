import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The settings of the flow engine that operations set without code, `FLOW_ENGINE_*`. Each one set
 * wins over the same setting of `flowEngine.configure(...)`; one left unset keeps it.
 */
@Config(FQN, { prefix: 'FLOW_ENGINE' })
export class FlowEngineConfig {
  /**
   * `FLOW_ENGINE_MAX_TAKE_OVERS`: how many times the recovery may take over a run whose driver
   * died on the same step; the next time the run fails with `RunTakeOverLimitError` (3 by
   * default). A step that kills its process is not run again and again.
   */
  @Field('leyyo.core.Integer | undefined')
  maxTakeOvers: number | undefined;
  /**
   * `FLOW_ENGINE_STEP_TIMEOUT_MS`: how long a step may take when its connector gives no
   * `defaults.timeoutMs` (60000 by default); a step that never answers fails with
   * `StepTimeoutError` instead of holding its driver and its queue's job.
   */
  @Field('leyyo.core.Integer | undefined')
  stepTimeoutMs: number | undefined;
  /**
   * `FLOW_ENGINE_HAND_OFF_MS`: how long a run handed to the queue may wait for its job before the
   * recovery takes the job as lost and hands the run again (900000 by default); far longer than
   * `leaseMs`, so a backlog does not hand a run twice.
   */
  @Field('leyyo.core.Integer | undefined')
  handOffMs: number | undefined;
  /**
   * `FLOW_ENGINE_MAX_CALLED_RUNS`: how many runs may be called below one root run, at every depth
   * together (10000 by default); past it a call fails with `FlowCallLimitError`, so a flow that
   * calls itself twice does not fill the store.
   */
  @Field('leyyo.core.Integer | undefined')
  maxCalledRuns: number | undefined;
  /**
   * `FLOW_ENGINE_SIGNAL_KEEP_MS`: how long a signal that came before a run waited for it is kept
   * for the run (604800000, 7 days, by default); `0` keeps none.
   */
  @Field('leyyo.core.Integer | undefined')
  signalKeepMs: number | undefined;
}
