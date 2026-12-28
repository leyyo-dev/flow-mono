import { sagaIsolation } from './saga-isolation.ts';
import { logger, settings } from '@leyyo/core';
import type { RecordOutboxEvent } from '@leyyo/entity';
import { retryTool } from '@leyyo/util-retry';
import { SagaTakeOverLimitError } from './errors/saga-take-over-limit.error.ts';
import { sagaDelayer } from './saga-delayer.ts';
import { SagaResultError } from './errors/saga-result.error.ts';
import { errorOf } from './run-errors.ts';
import { resumedRefusal } from './resumed-refusal.ts';
import { sagaMetrics } from './saga-metrics.ts';
import { runWrites, type RunChanges } from './run-writes.ts';
import { sagaDrives } from './saga-drives.ts';
import { stepCalls } from './step-calls.ts';
import { stepTools } from './step-tools.ts';
import { runStore } from './run-store.ts';
import type { SagaRunRecord } from './saga-run.ts';
import { SagaSettings } from './saga.settings.ts';
import type { SagaStatus } from './saga-status.ts';
import type { SagaStep } from './saga.ts';
import { REPLY_EVENT, sagaReplies } from './saga-reply.ts';
import { FQN } from './leyyo/namespace.ts';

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

const log = logger.named(FQN.of('SagaDriver'));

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
  /**
   * Ends what keeps ending its process: a running run turns to compensating, its current step undone
   * too; a compensating one ends `failed`. Answers the run as written.
   */
  giveUp<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>): Promise<SagaRunRecord<D>>;
}

/** One turn of the driving loop: the run as written, and whether it ended. */
interface LoopStep<D> {
  readonly run: SagaRunRecord<D>;
  readonly isDone: boolean;
}

class SagaDriverImpl implements SagaDriver {
  isDriving(id: string): boolean {
    return sagaDrives.isDriving(id);
  }

  resume<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>): Promise<SagaRunRecord<D>> {
    return this._drive(plan, run, true);
  }

  drive<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>): Promise<SagaRunRecord<D>> {
    return this._drive(plan, run, false);
  }

  /** `isResumed` belongs to this drive alone: another one of the run may end while it runs. */
  private async _drive<D>(
    plan: SagaPlan<D>,
    run: SagaRunRecord<D>,
    isResumed: boolean,
  ): Promise<SagaRunRecord<D>> {
    try {
      // Every step runs in the isolation of the call that started the run, wherever it goes on.
      return await sagaDrives.track(run.id, () =>
        sagaIsolation.run(run, () => this._loop(plan, run, isResumed)),
      );
    } catch (e) {
      if (runWrites.isTakenOver(e)) {
        // Another driver took the run over (its lease ran out meanwhile): it goes on there.
        log.info('saga run taken over by another driver; this one stops', {
          saga: plan.fqn,
          id: run.id,
        });
        const stored = await runStore.repo().find(run.id);
        return (stored as SagaRunRecord<D> | undefined) ?? run;
      }
      throw e;
    }
  }

  private async _loop<D>(
    plan: SagaPlan<D>,
    start: SagaRunRecord<D>,
    isResumed: boolean,
  ): Promise<SagaRunRecord<D>> {
    const refused = await this._refuseChangedSteps(plan, start);
    if (refused !== undefined) {
      return refused;
    }
    let run = start;
    for (;;) {
      if (sagaDrives.isDraining() && (run.status === 'running' || run.status === 'compensating')) {
        return this._letGo(plan, run);
      }
      const next =
        run.status === 'running'
          ? await this._runStep(plan, run, isResumed)
          : run.status === 'compensating'
            ? await this._undoStep(plan, run)
            : { run, isDone: true };
      if (next.isDone) {
        return next.run;
      }
      run = next.run;
    }
  }

  /** The application stops: the run goes on in another pod, at its next recovery round. */
  private async _letGo<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>): Promise<SagaRunRecord<D>> {
    log.info('saga run let go; the application stops', { saga: plan.fqn, id: run.id });
    return runWrites.release(run);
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
  private async _runStep<D>(
    plan: SagaPlan<D>,
    start: SagaRunRecord<D>,
    isResumed: boolean,
  ): Promise<LoopStep<D>> {
    const index = start.step;
    const step = plan.steps[index];
    if (step === undefined) {
      return { run: await this._finish(plan, start, 'completed', {}), isDone: true };
    }
    if (step.waitFor !== undefined) {
      return this._runWait(plan, start, step, step.waitFor);
    }
    if (stepTools.isPastDeadline(start)) {
      // A step that did not start did nothing; one a dead driver tried may have done its work.
      const last = start.attempts > 0 ? index : index - 1;
      return { run: await this.timeOut(plan, start, last), isDone: false };
    }
    const outcome = await stepCalls.run({ plan, step, kind: 'run' }, start);
    const run = outcome.run;
    if (outcome.kind === 'stopped') {
      return { run, isDone: false };
    }
    if (outcome.kind === 'done' && step.awaitReply !== undefined) {
      const waited = await this._waitReply(plan, run, step, outcome.result);
      return { run: waited, isDone: waited.status === 'waiting' };
    }
    if (outcome.kind === 'done') {
      return { run: await this._keepResult(plan, run, step, outcome.result), isDone: false };
    }
    if (isResumed && resumedRefusal.is(outcome.error)) {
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
      run: await runWrites.write(run, {
        status: 'compensating',
        step: outcome.isRuntime ? index : index - 1,
        ...this._progress(run),
        error,
      }),
      isDone: false,
    };
  }

  /**
   * Writes the result of a step and moves to the next one. The command did its work, so a result
   * that cannot be kept never sends it again: the write is tried again, then the step is undone. A
   * store that takes neither write is down: its error is thrown.
   */
  private async _keepResult<D>(
    plan: SagaPlan<D>,
    run: SagaRunRecord<D>,
    step: SagaStep<D>,
    result: unknown,
  ): Promise<SagaRunRecord<D>> {
    let error: SagaResultError;
    try {
      const kept = stepTools.resultOf(plan, step, result);
      const results = { ...run.results, [step.name]: kept };
      const { times, ...delays } = stepTools.defaultRetry();
      for (let attempt = 1; ; attempt++) {
        try {
          return await runWrites.write(run, {
            step: run.step + 1,
            ...this._progress(run),
            results,
          });
        } catch (e) {
          if (runWrites.isTakenOver(e)) {
            throw e;
          }
          if (attempt > times) {
            throw stepTools.unkeptOf(plan, step, e);
          }
          await retryTool.wait(retryTool.delayOf({ times, ...delays }, attempt));
        }
      }
    } catch (e) {
      if (!(e instanceof SagaResultError)) {
        throw e;
      }
      error = e;
    }
    log.error('the result of a saga step cannot be kept; the step is undone', error, {
      saga: plan.fqn,
      id: run.id,
      step: step.name,
    });
    return runWrites.write(run, {
      status: 'compensating',
      ...this._progress(run),
      error: errorOf(error, step.name),
    });
  }

  /** The counters of a run whose step changed: no try of the next one yet, no take-over. */
  private _progress<D>(run: SagaRunRecord<D>): RunChanges {
    return { attempts: 0, ...((run.takeOvers ?? 0) > 0 ? { takeOvers: 0 } : {}) };
  }

  /**
   * A step that waits for an event: goes on with the one kept for the run, looked for before the
   * run waits or its time is over (a run taken over finds it here too), or waits.
   */
  private async _runWait<D>(
    plan: SagaPlan<D>,
    start: SagaRunRecord<D>,
    step: SagaStep<D>,
    { event, key, timeoutMs }: NonNullable<SagaStep<D>['waitFor']>,
  ): Promise<LoopStep<D>> {
    const waitKey = JSON.stringify([event, key(start.data, start.results)]);
    const early = await this._takeKept(start, step, waitKey);
    if (early !== undefined) {
      return { run: early, isDone: false };
    }
    if (stepTools.isPastDeadline(start)) {
      return { run: await this.timeOut(plan, start, start.step - 1), isDone: false };
    }
    const run = await this._wait(plan, start, step, { waitKey, timeoutMs });
    return { run, isDone: run.status === 'waiting' };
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
    const wait = {
      waitKey: JSON.stringify([REPLY_EVENT, key]),
      results: { ...start.results, [step.name]: key },
      timeoutMs: step.awaitReply?.timeoutMs,
    };
    return (await this._takeKept(start, step, wait.waitKey)) ?? this._wait(plan, start, step, wait);
  }

  /**
   * Puts the run to wait for the step's event or reply, and schedules the end of the wait. What was
   * kept for the run was looked for before; one kept while the wait was written is found here.
   */
  private async _wait<D>(
    plan: SagaPlan<D>,
    start: SagaRunRecord<D>,
    step: SagaStep<D>,
    wait: Pick<RunChanges, 'results'> & {
      readonly waitKey: string;
      readonly timeoutMs: number | undefined;
    },
  ): Promise<SagaRunRecord<D>> {
    const { timeoutMs, ...changes } = wait;
    const until =
      timeoutMs === undefined ? undefined : new Date(Date.now() + timeoutMs).toISOString();
    const run = await runWrites.write(
      start,
      {
        status: 'waiting',
        ...this._progress(start),
        ...changes,
        ...(until === undefined ? {} : { waitUntil: until }),
      },
      { unset: ['owner', 'leaseUntil'] },
    );
    const taken = await this._takeKept(run, step, wait.waitKey);
    if (taken !== undefined) {
      return taken;
    }
    if (until !== undefined) {
      await sagaDelayer.schedule(run.id, until);
    }
    log.info('saga run waits', { saga: plan.fqn, id: run.id, waitKey: wait.waitKey });
    return run;
  }

  /**
   * The run with the event or the reply that came before its wait; `undefined` without one. The
   * kept one goes only once the run has it, so a write that fails loses nothing.
   */
  private async _takeKept<D>(
    run: SagaRunRecord<D>,
    step: SagaStep<D>,
    waitKey: string,
  ): Promise<SagaRunRecord<D> | undefined> {
    const kept = await sagaReplies.findFor(
      run as SagaRunRecord<object>,
      step as SagaStep<object>,
      waitKey,
    );
    if (kept === undefined) {
      return undefined;
    }
    const taken = await runWrites.write(
      run,
      { ...kept.changes, ...this._progress(run), ...runWrites.lease() },
      { unset: ['waitKey', 'waitUntil'] },
    );
    await sagaReplies.drop(kept.id);
    return taken;
  }

  timeOut<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>, index: number): Promise<SagaRunRecord<D>> {
    log.warn('saga run timed out; the completed steps are undone', { saga: plan.fqn, id: run.id });
    return runWrites.write(
      run,
      {
        status: 'compensating',
        step: index,
        ...this._progress(run),
        error: errorOf(stepTools.timeoutOf(plan)),
      },
      { unset: ['waitKey', 'waitUntil'] },
    );
  }

  giveUp<D>(plan: SagaPlan<D>, run: SagaRunRecord<D>): Promise<SagaRunRecord<D>> {
    const step = plan.steps[run.step]?.name;
    const { maxTakeOvers } = settings.get(SagaSettings);
    const error = new SagaTakeOverLimitError({ saga: plan.fqn, id: run.id, maxTakeOvers });
    log.error('a saga run is taken over again and again; its step is given up', error, {
      saga: plan.fqn,
      id: run.id,
      step,
      status: run.status,
    });
    return run.status === 'compensating'
      ? this._finish(plan, run, 'failed', { compensationError: errorOf(error, step) })
      : runWrites.write(run, {
          status: 'compensating',
          ...this._progress(run),
          error: errorOf(error, step),
        });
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
    const outcome = await stepCalls.run({ plan, step, kind: 'compensate' }, start);
    if (outcome.kind === 'stopped') {
      return { run: outcome.run, isDone: false };
    }
    if (outcome.kind === 'failed') {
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
    const changes = { step: index - 1, ...this._progress(outcome.run) };
    return { run: await runWrites.write(outcome.run, changes), isDone: false };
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
    const done = await runWrites.write(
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
}

/**
 * The driver of the runs of this process.
 * @internal
 */
export const sagaDriver: SagaDriver = new SagaDriverImpl();
