import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';

/**
 * The Prometheus metrics of the sagas, made through `metricFactory` of `@leyyo/core` at their first
 * use; nothing is measured until the application plugs a metrics package into the core.
 */
export interface SagaMetrics {
  /** Counts a run that ended and measures how long it took, in seconds. */
  finished(saga: string, status: string, seconds: number): void;
  /** Only for tests: forgets the metrics. */
  $testReset(): void;
}

/** The metrics, once made. */
interface SagaMetricSet {
  readonly runs: MetricCounter;
  readonly duration: MetricHistogram;
}

class SagaMetricsImpl implements SagaMetrics {
  private _metrics: SagaMetricSet | undefined;

  finished(saga: string, status: string, seconds: number): void {
    const metrics = this._make();
    metrics.runs.inc({ saga, status });
    metrics.duration.observe({ saga, status }, Math.max(0, seconds));
  }

  $testReset(): void {
    this._metrics = undefined;
  }

  private _make(): SagaMetricSet {
    this._metrics ??= {
      runs: metricFactory.createCounter({
        name: 'saga_runs_total',
        help: 'Runs of sagas that ended, by saga and status',
        labelNames: ['saga', 'status'],
      }),
      duration: metricFactory.createHistogram({
        name: 'saga_run_duration_seconds',
        help: 'How long the runs of sagas took, from their start to their end',
        labelNames: ['saga', 'status'],
      }),
    };
    return this._metrics;
  }
}

/**
 * The metrics of the sagas, `saga_runs_total` and `saga_run_duration_seconds`; another driver
 * (`@leyyo/flow-saga-temporal`) counts its runs here too, so a dashboard sees every saga.
 */
export const sagaMetrics: SagaMetrics = new SagaMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.flow.saga.metrics', () => {
  sagaMetrics.$testReset();
});
