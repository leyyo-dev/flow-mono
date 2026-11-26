import { metricFactory, testResets, type MetricCounter } from '@leyyo/core';
import type { NodeJson } from '@leyyo/flow-types';
import { flowConnectors } from './flow-connectors.ts';
import type { StepOutcome } from './step-runner.ts';

/**
 * The Prometheus metrics of the engine, made through `metricFactory` of `@leyyo/core` at their
 * first use; nothing is measured until the application plugs a metrics package into the core.
 */
export interface FlowMetrics {
  /** Counts a step by the port it left by and that port's kind (`negative`, `error`, ...). */
  step(flow: string, connector: string, port: string, portKind: string): void;
  /**
   * Counts the step of a node by its outcome: the port of its result, `error` for an error; a hold
   * or a wait is not counted.
   */
  countStep(flow: string, node: NodeJson | undefined, outcome: StepOutcome): void;
  /** Counts a run that ended, by how. */
  finished(flow: string, status: string): void;
  /** Only for tests: forgets the metrics; they are made again at their first use. */
  $testReset(): void;
}

/** The metrics, once made. */
interface FlowMetricSet {
  readonly steps: MetricCounter;
  readonly runs: MetricCounter;
}

class FlowMetricsImpl implements FlowMetrics {
  private _metrics: FlowMetricSet | undefined;

  step(flow: string, connector: string, port: string, portKind: string): void {
    this._make().steps.inc({ flow, connector, port, port_kind: portKind });
  }

  countStep(flow: string, node: NodeJson | undefined, outcome: StepOutcome): void {
    const isHeldOrWaiting = !('error' in outcome) && (outcome.isHeld || outcome.wait !== undefined);
    if (node === undefined || isHeldOrWaiting) {
      return;
    }
    const port = 'error' in outcome ? 'error' : outcome.port;
    const kind = flowConnectors.portKindOf(node.connector, port, node.ports ?? []);
    this.step(flow, node.connector, port, kind);
  }

  finished(flow: string, status: string): void {
    this._make().runs.inc({ flow, status });
  }

  $testReset(): void {
    this._metrics = undefined;
  }

  private _make(): FlowMetricSet {
    this._metrics ??= {
      steps: metricFactory.createCounter({
        name: 'flow_steps_total',
        help: 'Steps of flow runs, by the port they left by and its kind',
        labelNames: ['flow', 'connector', 'port', 'port_kind'],
      }),
      runs: metricFactory.createCounter({
        name: 'flow_runs_total',
        help: 'Flow runs that ended, by how',
        labelNames: ['flow', 'status'],
      }),
    };
    return this._metrics;
  }
}

/** The metrics of the engine. */
export const flowMetrics: FlowMetrics = new FlowMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.flow.engine.metrics', () => {
  flowMetrics.$testReset();
});
