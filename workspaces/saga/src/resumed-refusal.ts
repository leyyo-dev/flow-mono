import { ForbiddenError, logger, UnauthorizedError } from '@leyyo/core';
import { errorOf } from './run-errors.ts';
import type { SagaRunError, SagaRunRecord } from './saga-run.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('SagaDriver'));

/**
 * A step of a resumed run refused as not authenticated or not authorized (finding 11b-50 of the
 * review of 2026-11-30): the run went on outside the call that started it and keeps only that
 * call's isolation, never its identity, so the refusal says the run has no caller, not that the
 * work was refused. Undoing the completed steps for it would undo work the starting caller was
 * allowed to do, so the run ends `failed` with the refusal as its `error`, nothing undone, and is
 * logged for a person: `sagas.retryCompensation(id)` undoes it with that person's rights, or
 * `sagas.close(id)` closes it as handled.
 */
class ResumedRefusal {
  /** Whether the error refuses the caller: not authenticated (401) or not authorized (403). */
  is(error: unknown): boolean {
    return error instanceof UnauthorizedError || error instanceof ForbiddenError;
  }

  /**
   * Logs the refusal and gives the changes of the run that stops: the refusal as its `error`, and
   * its step at the last completed one (the refused step did nothing), where a compensation that a
   * person starts begins.
   */
  changesOf(
    saga: string,
    run: SagaRunRecord,
    step: string,
    refusal: unknown,
  ): { readonly step: number; readonly error: SagaRunError } {
    log.error(
      'a step of a saga run that went on outside its call was not authorized; the run stops and nothing is undone',
      refusal,
      {
        saga,
        id: run.id,
        step,
        hint: 'A run keeps the isolation of the call that started it, never its identity: a command that checks the caller is refused once the run goes on in a job, a wake, an event or a take-over.',
        fix: 'Let the command of the step authorize a saga run without a user (a service identity or a check of the run), then retry the compensation or close the run (sagas.retryCompensation, sagas.close).',
      },
    );
    return { step: run.step - 1, error: errorOf(refusal, step) };
  }
}

/**
 * The refusals of resumed runs.
 * @internal
 */
export const resumedRefusal = new ResumedRefusal();
