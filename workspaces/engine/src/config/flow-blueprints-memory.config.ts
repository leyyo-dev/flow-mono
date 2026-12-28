import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The exception that lets a memory store of the blueprints of flows run outside `development` and
 * `test` (`FLOW_BLUEPRINTS_MEMORY_*`).
 */
@Config(FQN, { prefix: 'FLOW_BLUEPRINTS_MEMORY', onDemand: true })
export class FlowBlueprintsMemoryConfig {
  /**
   * `FLOW_BLUEPRINTS_MEMORY_REASON`: why a memory store of the blueprints of flows is fine in this
   * environment (a demo, a preview deploy). It keeps them in one pod and loses them when the pod
   * dies; without a reason it is refused outside `development` and `test`.
   */
  @Field('string | undefined')
  reason?: string;
}
