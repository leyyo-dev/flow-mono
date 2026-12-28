import { BaseError, getFqn, logger } from '@leyyo/core';
import { cqrsCommands } from '@leyyo/cqrs';
import {
  sagaIsolation,
  sagaMetrics,
  SagaResultError,
  sagas,
  SagaStepTimeoutError,
  type SagaStep,
  type SagaStepContext,
} from '@leyyo/flow-saga';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { stepTries } from './step-tries.ts';
import type { StepCall, TemporalSagaRun } from './workflow-types.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('SagaActivities'));

/** What the workflow asks of the process: the steps' commands, the keys of waits, the end. */
export interface SagaActivities {
  /** Sends the command of a step and answers its result (JSON). */
  runStep(call: StepCall): Promise<unknown>;
  /** Sends the command that undoes a step. */
  compensateStep(call: StepCall): Promise<unknown>;
  /** The correlation key of a waiting step. */
  waitKey(call: StepCall): Promise<string>;
  /** The end of a run: its metrics and its end event, in the run's isolation. */
  finished(run: TemporalSagaRun, isolation?: StepCall['isolation']): Promise<void>;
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
    return sagaIsolation.run(call, () =>
      Promise.resolve(step.waitFor?.key(call.data as object, call.results) ?? ''),
    );
  }

  async finished(run: TemporalSagaRun, isolation?: StepCall['isolation']): Promise<void> {
    const saga = sagas.find(run.saga);
    const topics = saga?.topics as Readonly<Record<string, string>> | undefined;
    const topic = topics?.[run.status] ?? `${run.saga}.${run.status}`;
    // The end is counted and logged once; the tries that follow only call onEnd again.
    if (Context.current().info.attempt === 1) {
      this._record(run);
    }
    const onEnd = this._onEnd;
    if (onEnd !== undefined) {
      await sagaIsolation.run(isolation === undefined ? {} : { isolation }, () =>
        onEnd(topic, run),
      );
    }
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
    let result: unknown;
    try {
      result = await stepTries.run(call, () =>
        sagaIsolation.run(call, () => this._command(step, call, ctx, kind)),
      );
    } catch (e) {
      throw this._failureOf(e, step);
    }
    // Nothing reads the result of a compensation.
    return kind === 'run' ? this._resultOf(result, call) : null;
  }

  /** Builds the command with the step's function and sends it. */
  private async _command(
    step: SagaStep<object>,
    call: StepCall,
    ctx: SagaStepContext,
    kind: 'run' | 'compensate',
  ): Promise<unknown> {
    const data = call.data as object;
    const command =
      kind === 'run' ? step.run?.(data, ctx) : step.compensate?.(data, call.results, ctx);
    return command === undefined ? null : cqrsCommands.send(command);
  }

  /** The result as the run keeps it; one that is no JSON ends the step without another try. */
  private _resultOf(result: unknown, call: StepCall): unknown {
    try {
      // A function or a symbol has no JSON text; `undefined` is no result.
      const text = JSON.stringify(result) as string | undefined;
      return text === undefined ? null : (JSON.parse(text) as unknown);
    } catch (e) {
      const error = new SagaResultError({
        saga: call.saga,
        step: call.step,
        reason: BaseError.cast(e).message,
      });
      throw ApplicationFailure.create({
        type: getFqn(SagaResultError) ?? SagaResultError.name,
        message: error.message,
        nonRetryable: true,
      });
    }
  }

  /** A failure Temporal tries again (a runtime failure) or not (a refusal), named by its class. */
  private _failureOf(error: unknown, step: SagaStep<object>): ApplicationFailure {
    let isRetryable: boolean;
    try {
      // A try out of time may have done its work: never a refusal, whatever the step says.
      isRetryable =
        error instanceof SagaStepTimeoutError ||
        (step.isRetryable ?? ((e: unknown) => sagas.isRetryable(e)))(error);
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
