import { BaseError, DeveloperError, getFqn, logger, settings, type ErrorParams } from '@leyyo/core';
import { commands } from '@leyyo/cqrs';
import { RecordNotFoundError, RevisionConflictError, type RecordOutboxEvent } from '@leyyo/entity';
import { retryTool, type RetryOptions } from '@leyyo/util-retry';
import { SagaStepTimeoutError } from './errors/saga-step-timeout.error.ts';
import { runStore } from './run-store.ts';
import type { SagaRunError, SagaRunRecord } from './saga-run.ts';
import { SagaSettings } from './saga.settings.ts';
import type { SagaStatus } from './saga-status.ts';
import type { SagaStep, SagaStepContext } from './saga.ts';

/**
 * A saga as the driver runs it.
 * @internal
 */
export interface SagaPlan<D> {
  readonly fqn: string;
  /** The FQN as a topic key: `velo.sales.place-order`. */
  readonly topicKey: string;
  readonly steps: readonly SagaStep<D>[];
  /** Whether an error is a runtime failure, when the step has no `isRetryable`. */
  readonly isRetryable: (error: unknown) => boolean;
}

/** How a call of a step (or its compensation) went, after its tries. */
type Outcome<D> =
  | { readonly ok: true; readonly result: unknown; readonly run: SagaRunRecord<D> }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly isRuntime: boolean;
      readonly run: SagaRunRecord<D>;
    };

/** The changes of a write of a run. */
type RunChanges = Partial<
  Pick<
    SagaRunRecord,
    | 'status'
    | 'step'
    | 'results'
    | 'error'
    | 'compensationError'
    | 'attempts'
    | 'owner'
    | 'leaseUntil'
    | 'finishedAt'
  >
>;

const log = logger.named('leyyo.flow.saga.SagaDriver');

/**
 * The name a run keeps for an error: the FQN of its class (`leyyo.core.ConflictError`), as the
 * error answers carry it and `findByFqn` revives it; the class name for a class without an FQN, and
 * the `typeof` of a thrown value that is not an error.
 */
function errorNameOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return typeof error;
  }
  return getFqn(error.constructor) ?? error.name;
}

/** The error of a step as a run keeps it. */
function errorOf(error: unknown, step?: string): SagaRunError {
  return {
    ...(step === undefined ? {} : { step }),
    name: errorNameOf(error),
    message: BaseError.cast(error).message,
  };
}
/**
 * Drives runs: one step after the other, each sent as a command and tried again after a runtime
 * failure; on a refusal (or a runtime failure after its tries) the completed steps are undone in
 * reverse order. Every change of the run is written with its revision, so a run another driver
 * took over is left to it.
 * @internal
 */
export interface SagaDriver {
  /** Whether this process drives the run now. */
  isDriving(id: string): boolean;
  /**
   * Drives the run to its end; answers it as it ended, or as it is stored when another driver
   * took it over. A failure of the store is thrown; the run is recovered after its lease.
   */
  drive<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>): Promise<SagaRunRecord<D>>;
}

class SagaDriverImpl implements SagaDriver {
  /** The runs this process drives now. */
  private readonly _driving = new Set<string>();

  isDriving(id: string): boolean {
    return this._driving.has(id);
  }

  async drive<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>): Promise<SagaRunRecord<D>> {
    this._driving.add(run.id);
    try {
      return await this._loop(plan, run);
    } catch (e) {
      if (e instanceof RevisionConflictError || e instanceof RecordNotFoundError) {
        // Another driver took the run over (its lease ran out meanwhile): it goes on there.
        log.info('saga run taken over by another driver; this one stops', {
          saga: plan.fqn,
          id: run.id,
        });
        const stored = await runStore.repo().find(run.id);
        return (stored as SagaRunRecord<D> | undefined) ?? run;
      }
      throw e;
    } finally {
      this._driving.delete(run.id);
    }
  }

  private async _loop<D>(plan: SagaPlan<D>, start: SagaRunRecord<D>): Promise<SagaRunRecord<D>> {
    let run = start;
    const names = plan.steps.map((s) => s.name);
    if (run.steps.join(',') !== names.join(',')) {
      const error = new DeveloperError(
        'leyyo.flow.saga.steps-changed',
        `The steps of the saga ${plan.fqn} changed while a run of it was not finished`,
        {
          saga: plan.fqn,
          id: run.id,
          stored: run.steps,
          defined: names,
          hint: 'A run keeps the index of its step; another list of steps would run or undo the wrong one.',
          fix: 'Keep the steps of a saga while runs of it are open; for a new flow define a saga with a new FQN and let the old one finish.',
        },
      );
      log.error('saga run cannot go on', error, { saga: plan.fqn, id: run.id });
      return this._finish(plan, run, 'failed', { compensationError: errorOf(error) });
    }
    for (;;) {
      if (run.status === 'running') {
        const index = run.step;
        const step = plan.steps[index];
        if (step === undefined) {
          return this._finish(plan, run, 'completed', {});
        }
        const outcome = await this._call(plan, run, step, 'run');
        run = outcome.run;
        if (outcome.ok) {
          run = await this._write(run, {
            step: index + 1,
            attempts: 0,
            results: { ...run.results, [step.name]: outcome.result },
          });
          continue;
        }
        const error = errorOf(outcome.error, step.name);
        log.warn('saga step failed; the completed steps are undone', {
          saga: plan.fqn,
          id: run.id,
          step: step.name,
          error: error.name,
          isRuntime: outcome.isRuntime,
        });
        // A refused step did nothing; one that failed at runtime may have done its work.
        run = await this._write(run, {
          status: 'compensating',
          step: outcome.isRuntime ? index : index - 1,
          attempts: 0,
          error,
        });
      } else if (run.status === 'compensating') {
        let index = run.step;
        while (index >= 0 && plan.steps[index]?.compensate === undefined) {
          index--;
        }
        const step = plan.steps[index];
        if (step === undefined) {
          return this._finish(plan, run, 'compensated', {});
        }
        const outcome = await this._call(plan, run, step, 'compensate');
        run = outcome.run;
        if (!outcome.ok) {
          const error = errorOf(outcome.error, step.name);
          log.error('saga compensation failed; the run needs a person', outcome.error, {
            saga: plan.fqn,
            id: run.id,
            step: step.name,
          });
          return this._finish(plan, run, 'failed', { compensationError: error });
        }
        run = await this._write(run, { step: index - 1, attempts: 0 });
      } else {
        return run;
      }
    }
  }

  /** Calls a step or its compensation, with its tries; renews the lease before every try. */
  private async _call<D>(
    plan: SagaPlan<D>,
    start: SagaRunRecord<D>,
    step: SagaStep<D>,
    kind: 'run' | 'compensate',
  ): Promise<Outcome<D>> {
    const retry = this._retryOf(step);
    const isRetryable = step.isRetryable ?? plan.isRetryable;
    let run = start;
    for (let attempt = run.attempts + 1; ; attempt++) {
      run = await this._write(run, {
        attempts: attempt,
        owner: runStore.owner,
        leaseUntil: this._leaseUntil(),
      });
      const ctx: SagaStepContext = {
        runId: run.id,
        saga: plan.fqn,
        step: step.name,
        key: kind === 'run' ? `${run.id}.${step.name}` : `${run.id}.${step.name}.compensate`,
        attempt,
        results: run.results,
      };
      try {
        const command =
          kind === 'run'
            ? step.run(run.data, ctx)
            : // Only steps with a compensation reach here.
              (step.compensate?.(run.data, run.results, ctx) as object);
        const result = await this._timed(plan, step, commands.send(command));
        return { ok: true, result: result === undefined ? null : structuredClone(result), run };
      } catch (e) {
        const isRuntime = this._isRetryable(isRetryable, e);
        if (!isRuntime || attempt > retry.times) {
          return { ok: false, error: e, isRuntime, run };
        }
        const delayMs = retryTool.delayOf(retry, attempt);
        log.warn('saga step failed; tried again', {
          saga: plan.fqn,
          id: run.id,
          step: step.name,
          kind,
          attempt,
          delayMs,
          error: errorNameOf(e),
        });
        await retryTool.wait(delayMs);
      }
    }
  }

  /** Asks the classifier; one that throws counts as a refusal. */
  private _isRetryable(isRetryable: (error: unknown) => boolean, error: unknown): boolean {
    try {
      return isRetryable(error);
    } catch (e) {
      log.warn('an isRetryable of a saga step failed; the error counts as a refusal', e);
      return false;
    }
  }

  /** The retry of a step, else the settings'. */
  private _retryOf<D>(step: SagaStep<D>): RetryOptions {
    if (step.retry !== undefined) {
      return step.retry;
    }
    const s = settings.get(SagaSettings);
    return { times: s.retryTimes, delayMs: s.retryDelayMs, maxDelayMs: s.retryMaxDelayMs };
  }

  /** The call within the step's `timeoutMs`, else `SagaStepTimeoutError`. */
  private async _timed<D>(
    plan: SagaPlan<D>,
    step: SagaStep<D>,
    call: Promise<unknown>,
  ): Promise<unknown> {
    const { timeoutMs } = step;
    if (timeoutMs === undefined) {
      return call;
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const params: ErrorParams = { saga: plan.fqn, step: step.name, timeoutMs };
        reject(new SagaStepTimeoutError(params));
      }, timeoutMs);
    });
    try {
      return await Promise.race([call, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Ends the run: its last write and its end event, in one transaction. */
  private async _finish<D>(
    plan: SagaPlan<D>,
    run: SagaRunRecord<D>,
    status: SagaStatus,
    changes: RunChanges,
  ): Promise<SagaRunRecord<D>> {
    const compensationError = changes.compensationError;
    const event: RecordOutboxEvent = {
      topic: `${plan.topicKey}.${status}`,
      data: {
        saga: plan.fqn,
        id: run.id,
        revision: run._revision + 1,
        status,
        data: run.data,
        results: run.results,
        ...(run.error === undefined ? {} : { error: run.error }),
        ...(compensationError === undefined ? {} : { compensationError }),
      },
    };
    const done = await this._write(
      run,
      { ...changes, status, attempts: 0, finishedAt: new Date().toISOString() },
      { events: [event], unset: ['owner', 'leaseUntil'] },
    );
    if (status !== 'failed') {
      log.info(`saga ${status}`, { saga: plan.fqn, id: run.id });
    }
    return done;
  }

  /** Writes changes of the run under its revision; a conflict means another driver took it. */
  private async _write<D>(
    run: SagaRunRecord<D>,
    changes: RunChanges,
    extra: {
      readonly events?: readonly RecordOutboxEvent[];
      readonly unset?: readonly string[];
    } = {},
  ): Promise<SagaRunRecord<D>> {
    const next = await runStore.repo().update(run.id, changes, {
      revision: run._revision,
      ...extra,
    });
    return next as SagaRunRecord<D>;
  }

  /** The end of a lease taken now. */
  private _leaseUntil(): string {
    return new Date(Date.now() + Math.max(1, settings.get(SagaSettings).leaseMs)).toISOString();
  }
}

/**
 * The driver of the runs of this process.
 * @internal
 */
export const sagaDriver: SagaDriver = new SagaDriverImpl();
