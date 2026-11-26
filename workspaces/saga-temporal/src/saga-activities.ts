import { BaseError, getFqn, logger } from '@leyyo/core';
import { commands } from '@leyyo/cqrs';
import { sagaMetrics, sagas, type SagaStep, type SagaStepContext } from '@leyyo/flow-saga';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import type { StepCall, TemporalSagaRun } from './workflow-types.ts';

const log = logger.named('leyyo.flow.temporal.SagaActivities');

/** What the workflow asks of the process: the steps' commands, the keys of waits, the end. */
export interface SagaActivities {
  /** Sends the command of a step and answers its result (JSON). */
  runStep(call: StepCall): Promise<unknown>;
  /** Sends the command that undoes a step. */
  compensateStep(call: StepCall): Promise<unknown>;
  /** The correlation key of a waiting step. */
  waitKey(call: StepCall): Promise<string>;
  /** The end of a run: its metrics and its end event. */
  finished(run: TemporalSagaRun): Promise<void>;
}

/** What the application does with the end of a run: publishes `{saga}.{status}`, for instance. */
export type SagaEndHandler = (topic: string, run: TemporalSagaRun) => Promise<void>;

/**
 * The activities, run in the application's worker where the sagas are defined: they build the
 * commands with the steps' functions and send them with `@leyyo/cqrs`.
 * @internal
 */
export class SagaActivitiesImpl implements SagaActivities {
  constructor(private readonly _onEnd: SagaEndHandler | undefined) {}

  runStep(call: StepCall): Promise<unknown> {
    return this._send(call, 'run');
  }

  compensateStep(call: StepCall): Promise<unknown> {
    return this._send(call, 'compensate');
  }

  waitKey(call: StepCall): Promise<string> {
    const step = this._stepOf(call);
    return Promise.resolve(step.waitFor?.key(call.data as object, call.results) ?? '');
  }

  async finished(run: TemporalSagaRun): Promise<void> {
    const saga = sagas.find(run.saga);
    const topics = saga?.topics as Readonly<Record<string, string>> | undefined;
    const topic = topics?.[run.status] ?? `${run.saga}.${run.status}`;
    // The end is counted and logged once; the tries that follow only call onEnd again.
    if (Context.current().info.attempt === 1) {
      this._record(run);
    }
    await this._onEnd?.(topic, run);
  }

  /** The metrics and the log line of the end of a run. */
  private _record(run: TemporalSagaRun): void {
    const seconds = (Date.parse(run.finishedAt ?? '') - Date.parse(run.startedAt)) / 1000;
    try {
      sagaMetrics.finished(run.saga, run.status, Number.isNaN(seconds) ? 0 : seconds);
    } catch (e) {
      // Metrics never keep the end of a run from being handled.
      log.warn('the metrics of a saga run were not written', e, { saga: run.saga, id: run.id });
    }
    if (run.status === 'failed') {
      log.error('a saga run failed in its compensation', { saga: run.saga, id: run.id });
    } else {
      log.info(`saga ${run.status}`, { saga: run.saga, id: run.id });
    }
  }

  /** Builds and sends the command; an error leaves as a failure that names its class. */
  private async _send(call: StepCall, kind: 'run' | 'compensate'): Promise<unknown> {
    const step = this._stepOf(call);
    const ctx: SagaStepContext = {
      runId: call.runId,
      saga: call.saga,
      step: call.step,
      key: kind === 'run' ? `${call.runId}.${call.step}` : `${call.runId}.${call.step}.compensate`,
      attempt: Context.current().info.attempt,
      results: call.results,
    };
    const data = call.data as object;
    try {
      const command =
        kind === 'run' ? step.run?.(data, ctx) : step.compensate?.(data, call.results, ctx);
      if (command === undefined) {
        return null;
      }
      const result = await commands.send(command);
      return result === undefined ? null : (JSON.parse(JSON.stringify(result)) as unknown);
    } catch (e) {
      throw this._failureOf(e, step);
    }
  }

  /** A failure Temporal tries again (a runtime failure) or not (a refusal), named by its class. */
  private _failureOf(error: unknown, step: SagaStep<object>): ApplicationFailure {
    let isRetryable: boolean;
    try {
      isRetryable = (step.isRetryable ?? ((e: unknown) => sagas.isRetryable(e)))(error);
    } catch {
      isRetryable = false;
    }
    const name = error instanceof Error ? (getFqn(error.constructor) ?? error.name) : typeof error;
    return ApplicationFailure.create({
      type: name,
      message: BaseError.cast(error).message,
      nonRetryable: !isRetryable,
    });
  }

  private _stepOf(call: StepCall): SagaStep<object> {
    const step = sagas.find(call.saga)?.spec.steps.find((s) => s.name === call.step);
    if (step === undefined) {
      throw ApplicationFailure.create({
        type: 'leyyo.core.DeveloperError',
        message: `The saga ${call.saga} with the step ${call.step} is not defined in this worker`,
        nonRetryable: true,
      });
    }
    return step;
  }
}
