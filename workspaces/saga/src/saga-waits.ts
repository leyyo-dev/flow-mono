import { BaseError, getFqn, logger } from '@leyyo/core';
import { sagaDriver, type SagaPlan } from './driver.ts';
import { SagaWaitTimeoutError } from './errors/saga-wait-timeout.error.ts';
import { runStore } from './run-store.ts';
import { runWrites } from './run-writes.ts';
import type { SagaRunRecord } from './saga-run.ts';
import type { SagaReply, SagaStep } from './saga.ts';
import { sagaIsolation } from './saga-isolation.ts';
import { REPLY_EVENT, sagaReplies } from './saga-reply.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('SagaWaits'));
const PAGE = 100;

/**
 * The waits of the sagas: a signal goes on with the runs waiting for its event, a wake ends the
 * waits and the runs whose time is up. Every change claims the run with its revision first, so a
 * run another pod took is left to it.
 * @internal
 */
export class SagaWaits {
  constructor(
    private readonly _planOf: (fqn: string) => SagaPlan<object> | undefined,
    private readonly _fqns: () => readonly string[],
  ) {}

  /**
   * Goes on with the runs waiting for the event with the key; answers how many; see `Sagas`. One
   * that fails keeps no other from the event, its error comes last.
   */
  async signal(event: string, key: string, data: unknown): Promise<number> {
    let count = 0;
    const errors: unknown[] = [];
    const runs = await this._list([
      { name: 'status', op: 'eq', values: ['waiting'] },
      { name: 'waitKey', op: 'eq', values: [JSON.stringify([event, key])] },
    ]);
    for (const run of runs) {
      // The reply of a job names one run by the job's id; an event's key may repeat in each tenant.
      if (event !== REPLY_EVENT && !sagaIsolation.isOwn(run)) {
        continue;
      }
      try {
        count += (await this._hand(run, event, data)) ? 1 : 0;
      } catch (e) {
        log.warn('a saga run did not go on with its event', e, { id: run.id, event });
        errors.push(e);
      }
    }
    if (errors.length > 0) {
      throw errors[0];
    }
    return count;
  }

  /** Goes on with a waiting run and the event's data; `false` when another pod took the run. */
  private async _hand(run: SagaRunRecord<object>, event: string, data: unknown): Promise<boolean> {
    const plan = this._planOf(run.saga);
    const step = plan?.steps[run.step];
    if (plan === undefined || step === undefined) {
      return false;
    }
    const claimed = await this._claim(run, this._resumed(run, step, data));
    if (claimed === undefined) {
      return false;
    }
    log.info('saga event came; the run goes on', { saga: run.saga, id: run.id, event });
    await this._drive(plan, claimed);
    return true;
  }

  /**
   * The changes that end a wait: the event's data as the step's result, or, for the reply of a
   * queued command (`awaitReply`), its result, or its refusal, which undoes the steps before.
   */
  private _resumed(
    run: SagaRunRecord<object>,
    step: SagaStep<object>,
    data: unknown,
  ): Partial<SagaRunRecord<object>> {
    const answer = step.awaitReply === undefined ? { result: data } : ((data ?? {}) as SagaReply);
    return sagaReplies.changesOf(run, step, answer);
  }

  /** Ends a run's wait and deadline when due at `at`; what the delayer calls; see `Sagas`. */
  async wake(runId: string, at: string): Promise<SagaRunRecord<object> | undefined> {
    const run = (await runStore.repo().find(runId)) as SagaRunRecord<object> | undefined;
    const plan = run === undefined ? undefined : this._planOf(run.saga);
    if (run === undefined || plan === undefined) {
      return run;
    }
    const isWaitOver =
      run.status === 'waiting' && run.waitUntil !== undefined && run.waitUntil <= at;
    // A driver that holds the run ends it at the deadline itself, once the command it runs ended;
    // a run whose driver died is the recovery's.
    const isDeadlineOver =
      run.status === 'waiting' && run.deadline !== undefined && run.deadline <= at;
    if (!isDeadlineOver && !isWaitOver) {
      return run;
    }
    return (
      (await this._takeKept(plan, run)) ??
      (isDeadlineOver ? this._endDeadline(plan, run) : this._endWait(plan, run))
    );
  }

  /**
   * Goes on with a run whose event or reply was kept but never taken: its driver stopped, or its
   * store failed, right after the wait was written. `undefined` when nothing was kept. A run past
   * its deadline is undone by its drive then, with the answer among its results.
   */
  private async _takeKept(
    plan: SagaPlan<object>,
    run: SagaRunRecord<object>,
  ): Promise<SagaRunRecord<object> | undefined> {
    const step = plan.steps[run.step];
    const kept =
      step === undefined || run.waitKey === undefined
        ? undefined
        : await sagaReplies.findFor(run, step, run.waitKey);
    if (kept === undefined) {
      return undefined;
    }
    const claimed = await this._claim(run, kept.changes);
    if (claimed === undefined) {
      return run;
    }
    await sagaReplies.drop(kept.id);
    log.info('a saga run takes the answer kept for it', { saga: run.saga, id: run.id });
    return this._drive(plan, claimed);
  }

  /** The wait timed out: the steps before it are undone with `SagaWaitTimeoutError`. */
  private async _endWait(
    plan: SagaPlan<object>,
    run: SagaRunRecord<object>,
  ): Promise<SagaRunRecord<object>> {
    const step = plan.steps[run.step];
    const error = new SagaWaitTimeoutError({
      saga: plan.fqn,
      step: step?.name,
      timeoutMs: step?.waitFor?.timeoutMs ?? step?.awaitReply?.timeoutMs,
    });
    // A queued command that never answered may have run: its step is undone too.
    const claimed = await this._claim(run, {
      status: 'compensating',
      step: step?.awaitReply === undefined ? run.step - 1 : run.step,
      error: {
        step: step?.name ?? '',
        name: getFqn(SagaWaitTimeoutError) ?? SagaWaitTimeoutError.name,
        message: error.message,
      },
    });
    return claimed === undefined ? run : this._drive(plan, claimed);
  }

  /** The run's deadline passed: what it did is undone with `SagaTimeoutError`. */
  private async _endDeadline(
    plan: SagaPlan<object>,
    run: SagaRunRecord<object>,
  ): Promise<SagaRunRecord<object>> {
    const claimed = await this._claim(run, {});
    if (claimed === undefined) {
      return run;
    }
    // A step that waits for an event did nothing; a queued command may have done its work.
    const isQueued = plan.steps[run.step]?.awaitReply !== undefined;
    const index = isQueued ? run.step : run.step - 1;
    return this._drive(plan, await sagaDriver.timeOut(plan, claimed, index));
  }

  /** Wakes the waiting runs whose wait or deadline passed: a safety net for a lost wake. */
  async recover(now: Date, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const at = now.toISOString();
    const elapsed = await this._list([
      { name: 'status', op: 'eq', values: ['waiting'] },
      { name: 'waitUntil', op: 'lt', values: [at] },
    ]);
    signal?.throwIfAborted();
    const expired = await this._list([
      { name: 'status', op: 'eq', values: ['waiting'] },
      { name: 'deadline', op: 'lt', values: [at] },
    ]);
    let count = 0;
    for (const id of new Set([...elapsed, ...expired].map((r) => r.id))) {
      signal?.throwIfAborted();
      const woken = await this._wakeSafely(id, at);
      count += woken ? 1 : 0;
    }
    return count;
  }

  private async _wakeSafely(id: string, at: string): Promise<boolean> {
    try {
      const run = await this.wake(id, at);
      return run !== undefined;
    } catch (e) {
      log.warn(
        'a waiting saga run could not be woken; a later round tries again',
        BaseError.cast(e),
        { id },
      );
      return false;
    }
  }

  /** Takes the run with its revision and a lease of this process; `undefined` when another pod did. */
  private async _claim(
    run: SagaRunRecord<object>,
    changes: Readonly<Record<string, unknown>>,
  ): Promise<SagaRunRecord<object> | undefined> {
    try {
      return (await runStore.repo().update(
        run.id,
        {
          ...changes,
          attempts: 0,
          ...runWrites.lease(),
        },
        { revision: run._revision, unset: ['waitKey', 'waitUntil'] },
      )) as SagaRunRecord<object>;
    } catch (e) {
      if (runWrites.isTakenOver(e)) {
        return undefined;
      }
      throw e;
    }
  }

  private _drive(
    plan: SagaPlan<object>,
    run: SagaRunRecord<object>,
  ): Promise<SagaRunRecord<object>> {
    // A run that waited goes on outside the call that started it (an event, a reply, a timer).
    return sagaDriver.resume(plan, run);
  }

  /**
   * The runs of the sagas defined here that match, page by page in the order of their ids. A page
   * goes on after the last run read (the page token of the list, a keyset), never at an offset: a
   * run that leaves the set meanwhile (another pod claims it, its wait ends) pulls no later run
   * past the loop, so a signal misses no waiting run. No page is counted (`shouldCount: false`).
   */
  private async _list(
    where: readonly { name: string; op: string; values: unknown[] }[],
  ): Promise<SagaRunRecord<object>[]> {
    const fqns = this._fqns();
    if (fqns.length === 0) {
      return [];
    }
    const runs: SagaRunRecord<object>[] = [];
    let pageToken: string | undefined;
    for (;;) {
      const page = await runStore.repo().list(
        {
          where: [{ name: 'saga', op: 'in', values: [...fqns] }, ...where],
          orderBy: [{ name: 'id', direction: 'asc' }],
        } as never,
        {
          limit: PAGE,
          isConsistent: true,
          shouldCount: false,
          ...(pageToken === undefined ? {} : { pageToken }),
        },
      );
      runs.push(...(page.items as SagaRunRecord<object>[]));
      pageToken = page.pagination.nextPageToken;
      if (page.pagination.more !== true || pageToken === undefined) {
        return runs;
      }
    }
  }
}
