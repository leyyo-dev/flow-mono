import { sagaIsolation } from './saga-isolation.ts';
import { logger, settings } from '@leyyo/core';
import { commands } from '@leyyo/cqrs';
import { RecordNotFoundError, RevisionConflictError, type RecordOutboxEvent } from '@leyyo/entity';
import { retryTool } from '@leyyo/util-retry';
import { SagaTimeoutError } from './errors/saga-timeout.error.ts';
import { sagaDelayer } from './saga-delayer.ts';
import { errorOf, errorNameOf } from './run-errors.ts';
import { resumedRefusal } from './resumed-refusal.ts';
import { sagaMetrics } from './saga-metrics.ts';
import { stepTools } from './step-tools.ts';
import { runStore } from './run-store.ts';
import type { SagaRunRecord } from './saga-run.ts';
import { SagaSettings } from './saga.settings.ts';
import type { SagaStatus } from './saga-status.ts';
import type { SagaStep, SagaStepContext } from './saga.ts';
import { REPLY_EVENT, sagaReplies } from './saga-reply.ts';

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
  /** How long a whole run may take, from the saga's spec. */
  readonly timeoutMs?: number;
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
    | 'waitKey'
    | 'waitUntil'
  >
>;

const log = logger.named('leyyo.flow.saga.SagaDriver');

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
  /**
   * `drive` for a run that goes on outside the call that started it (a take-over by `recover`, a
   * wake, an event, a reply): a step refused there as not authenticated or not authorized (401,
   * 403) stops the run instead of undoing it (`resumedRefusal`).
   */
  resume<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>): Promise<SagaRunRecord<D>>;
  /** Turns a run to compensating because its deadline passed; `index` is the last step to undo. */
  timeOut<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>, index: number): Promise<SagaRunRecord<D>>;
}

/** One turn of the driving loop: the run as written, and whether it ended. */
interface LoopStep<D> {
  readonly run: SagaRunRecord<D>;
  readonly isDone: boolean;
}

class SagaDriverImpl implements SagaDriver {
  /** The runs this process drives now. */
  private readonly _driving = new Set<string>();
  /** The runs of `_driving` that go on outside the call that started them (`resume`). */
  private readonly _resumed = new Set<string>();

  isDriving(id: string): boolean {
    return this._driving.has(id);
  }

  resume<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>): Promise<SagaRunRecord<D>> {
    this._resumed.add(run.id);
    return this.drive(plan, run);
  }

  async drive<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>): Promise<SagaRunRecord<D>> {
    this._driving.add(run.id);
    try {
      // Every step runs in the isolation of the call that started the run, wherever it goes on.
      return await sagaIsolation.run(run, () => this._loop(plan, run));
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
      this._resumed.delete(run.id);
    }
  }

  private async _loop<D>(plan: SagaPlan<D>, start: SagaRunRecord<D>): Promise<SagaRunRecord<D>> {
    const refused = await this._refuseChangedSteps(plan, start);
    if (refused !== undefined) {
      return refused;
    }
    let run = start;
    for (;;) {
      const next =
        run.status === 'running'
          ? await this._runStep(plan, run)
          : run.status === 'compensating'
            ? await this._undoStep(plan, run)
            : { run, isDone: true };
      if (next.isDone) {
        return next.run;
      }
      run = next.run;
    }
  }

  /** Fails a run whose saga has other steps now; `undefined` when the steps are the same. */
  private async _refuseChangedSteps<D>(
    plan: SagaPlan<D>,
    run: SagaRunRecord<D>,
  ): Promise<SagaRunRecord<D> | undefined> {
    const error = stepTools.changedStepsOf(plan, run);
    if (error === undefined) {
      return undefined;
    }
    log.error('saga run cannot go on', error, { saga: plan.fqn, id: run.id });
    return this._finish(plan, run, 'failed', { compensationError: errorOf(error) });
  }

  /**
   * Runs the next step of a running run; a failure turns the run to compensating, but a refusal
   * as not authorized in a resumed run stops it (`resumedRefusal`).
   */
  private async _runStep<D>(plan: SagaPlan<D>, start: SagaRunRecord<D>): Promise<LoopStep<D>> {
    const index = start.step;
    const step = plan.steps[index];
    if (step === undefined) {
      return { run: await this._finish(plan, start, 'completed', {}), isDone: true };
    }
    if (this._isPastDeadline(start)) {
      // The deadline came before this step started: it did nothing, so the ones before are undone.
      return { run: await this._timeOut(plan, start, index - 1), isDone: false };
    }
    if (step.waitFor !== undefined) {
      return { run: await this._wait(plan, start, step), isDone: true };
    }
    const outcome = await this._call(plan, start, step, 'run');
    const run = outcome.run;
    if (outcome.ok && step.awaitReply !== undefined) {
      const waited = await this._waitReply(plan, run, step, outcome.result);
      return { run: waited, isDone: waited.status === 'waiting' };
    }
    if (outcome.ok) {
      return {
        run: await this._write(run, {
          step: index + 1,
          attempts: 0,
          results: { ...run.results, [step.name]: outcome.result },
        }),
        isDone: false,
      };
    }
    if (this._resumed.has(run.id) && resumedRefusal.is(outcome.error)) {
      const changes = resumedRefusal.changesOf(plan.fqn, run, step.name, outcome.error);
      const stopped = await this._finish(plan, { ...run, ...changes }, 'failed', changes);
      return { run: stopped, isDone: true };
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
    return {
      run: await this._write(run, {
        status: 'compensating',
        step: outcome.isRuntime ? index : index - 1,
        attempts: 0,
        error,
      }),
      isDone: false,
    };
  }

  /** Puts the run to wait for the step's event, and schedules the end of the wait. */
  private async _wait<D>(
    plan: SagaPlan<D>,
    start: SagaRunRecord<D>,
    step: SagaStep<D>,
  ): Promise<SagaRunRecord<D>> {
    const wait = step.waitFor;
    if (wait === undefined) {
      return start;
    }
    const key = wait.key(start.data, start.results);
    const until =
      wait.timeoutMs === undefined
        ? undefined
        : new Date(Date.now() + wait.timeoutMs).toISOString();
    const run = await this._write(
      start,
      {
        status: 'waiting',
        attempts: 0,
        waitKey: JSON.stringify([wait.event, key]),
        ...(until === undefined ? {} : { waitUntil: until }),
      },
      { unset: ['owner', 'leaseUntil'] },
    );
    if (until !== undefined) {
      await sagaDelayer.schedule(run.id, until);
    }
    log.info('saga waits for an event', { saga: plan.fqn, id: run.id, event: wait.event, key });
    return run;
  }

  /**
   * Puts the run to wait for the reply of the step's queued command, named by the job id its send
   * answered (kept as the step's result until the reply replaces it).
   */
  private async _waitReply<D>(
    plan: SagaPlan<D>,
    start: SagaRunRecord<D>,
    step: SagaStep<D>,
    jobId: unknown,
  ): Promise<SagaRunRecord<D>> {
    const key = typeof jobId === 'string' ? jobId : JSON.stringify(jobId);
    const timeoutMs = step.awaitReply?.timeoutMs;
    const until =
      timeoutMs === undefined ? undefined : new Date(Date.now() + timeoutMs).toISOString();
    const run = await this._write(
      start,
      {
        status: 'waiting',
        attempts: 0,
        results: { ...start.results, [step.name]: key },
        waitKey: JSON.stringify([REPLY_EVENT, key]),
        ...(until === undefined ? {} : { waitUntil: until }),
      },
      { unset: ['owner', 'leaseUntil'] },
    );
    const early = await sagaReplies.find(key);
    if (early !== undefined) {
      // The reply came before the wait was saved: the run takes it now, and the kept reply goes
      // only once that write is done, so a write that fails loses no reply.
      const taken = await this._write(
        run,
        sagaReplies.changesOf(run as SagaRunRecord<object>, step as SagaStep<object>, early),
        { unset: ['waitKey', 'waitUntil'] },
      );
      await sagaReplies.drop(key);
      return taken;
    }
    if (until !== undefined) {
      await sagaDelayer.schedule(run.id, until);
    }
    log.info('saga waits for the reply of a queued command', {
      saga: plan.fqn,
      id: run.id,
      jobId: key,
    });
    return run;
  }

  /**
   * Turns the run to compensating because its deadline passed; `index` is the last step to undo:
   * the current one when it may have done its work, the one before when it did not start.
   */
  async timeOut<D>(
    plan: SagaPlan<D>,
    run: SagaRunRecord<D>,
    index: number,
  ): Promise<SagaRunRecord<D>> {
    return this._timeOut(plan, run, index);
  }

  private async _timeOut<D>(
    plan: SagaPlan<D>,
    run: SagaRunRecord<D>,
    index: number,
  ): Promise<SagaRunRecord<D>> {
    const error = new SagaTimeoutError({ saga: plan.fqn, timeoutMs: plan.timeoutMs ?? 0 });
    log.warn('saga run timed out; the completed steps are undone', { saga: plan.fqn, id: run.id });
    return this._write(
      run,
      { status: 'compensating', step: index, attempts: 0, error: errorOf(error) },
      { unset: ['waitKey', 'waitUntil'] },
    );
  }

  /** Whether the run's deadline passed. */
  private _isPastDeadline<D>(run: SagaRunRecord<D>): boolean {
    return run.deadline !== undefined && run.deadline <= new Date().toISOString();
  }

  /** Undoes the next completed step of a compensating run, last first. */
  private async _undoStep<D>(plan: SagaPlan<D>, start: SagaRunRecord<D>): Promise<LoopStep<D>> {
    let index = start.step;
    while (index >= 0 && plan.steps[index]?.compensate === undefined) {
      index--;
    }
    const step = plan.steps[index];
    if (step === undefined) {
      return { run: await this._finish(plan, start, 'compensated', {}), isDone: true };
    }
    const outcome = await this._call(plan, start, step, 'compensate');
    if (!outcome.ok) {
      const error = errorOf(outcome.error, step.name);
      log.error('saga compensation failed; the run needs a person', outcome.error, {
        saga: plan.fqn,
        id: outcome.run.id,
        step: step.name,
      });
      return {
        run: await this._finish(plan, outcome.run, 'failed', { compensationError: error }),
        isDone: true,
      };
    }
    return { run: await this._write(outcome.run, { step: index - 1, attempts: 0 }), isDone: false };
  }

  /** Calls a step or its compensation, with its tries; renews the lease before every try. */
  private async _call<D>(
    plan: SagaPlan<D>,
    start: SagaRunRecord<D>,
    step: SagaStep<D>,
    kind: 'run' | 'compensate',
  ): Promise<Outcome<D>> {
    const retry = stepTools.retryOf(step);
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
            ? step.run?.(run.data, ctx)
            : // Only steps with a compensation reach here.
              (step.compensate?.(run.data, run.results, ctx) as object);
        if (command === undefined) {
          return { ok: true, result: null, run };
        }
        const result = await stepTools.timed(plan, step, commands.send(command));
        return { ok: true, result: result === undefined ? null : structuredClone(result), run };
      } catch (e) {
        const isRuntime = stepTools.isRetryable(isRetryable, e);
        if (!isRuntime || attempt > retry.times) {
          return { ok: false, error: e, isRuntime, run };
        }
        if (kind === 'run' && this._isPastDeadline(run)) {
          // The run's time is up while the step keeps failing: no more tries, the compensation starts.
          const timeout = new SagaTimeoutError({ saga: plan.fqn, timeoutMs: plan.timeoutMs ?? 0 });
          return { ok: false, error: timeout, isRuntime: true, run };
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
    const started = Date.parse(run.createdAt);
    sagaMetrics.finished(
      plan.fqn,
      status,
      Number.isNaN(started) ? 0 : (Date.now() - started) / 1000,
    );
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
