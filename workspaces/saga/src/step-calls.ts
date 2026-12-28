import { asl, callSignal, logger, timeLimits, type BaseError } from '@leyyo/core';
import { cqrsCommands } from '@leyyo/cqrs';
import { retryTool } from '@leyyo/util-retry';
import type { SagaPlan } from './driver.ts';
import { SagaStepTimeoutError } from './errors/saga-step-timeout.error.ts';
import { SagaTimeoutError } from './errors/saga-timeout.error.ts';
import { errorNameOf } from './run-errors.ts';
import { RunLease } from './run-lease.ts';
import { runWrites } from './run-writes.ts';
import { sagaDrives } from './saga-drives.ts';
import type { SagaRunRecord } from './saga-run.ts';
import type { SagaStep, SagaStepContext } from './saga.ts';
import { stepTools } from './step-tools.ts';
import { FQN } from './leyyo/namespace.ts';

/** How a call of a step (or its compensation) went, after its tries. */
type Outcome<D> =
  | { readonly kind: 'done'; readonly result: unknown; readonly run: SagaRunRecord<D> }
  /** The application stops before the next try: the run goes on in another pod. */
  | { readonly kind: 'stopped'; readonly run: SagaRunRecord<D> }
  | {
      readonly kind: 'failed';
      readonly error: unknown;
      /** Whether the command may have done its work: a runtime failure or a time that ran out. */
      readonly isRuntime: boolean;
      readonly run: SagaRunRecord<D>;
    };

/** The call of a step or of its compensation. */
interface StepCall<D> {
  readonly plan: SagaPlan<D>;
  readonly step: SagaStep<D>;
  readonly kind: 'run' | 'compensate';
}

/** The time of one try: how long, and the error once it passed. */
interface TryLimit {
  readonly ms: number;
  readonly error: BaseError;
}

/** How long a try past its limit is still waited for before it is given up. */
const SETTLE_MS = 60_000;
/** The longest timer of Node; a longer limit is none for one try. */
const MAX_TIMER_MS = 2_147_483_647;

const log = logger.named(FQN.of('SagaDriver'));

/** Sends the commands of the steps, with their tries, their time and the lease of the run. */
class StepCalls {
  /** Calls a step or its compensation with its tries; keeps the lease of the run meanwhile. */
  async run<D>(call: StepCall<D>, start: SagaRunRecord<D>): Promise<Outcome<D>> {
    let run = start;
    for (let attempt = run.attempts + 1; ; attempt++) {
      if (sagaDrives.isDraining()) {
        return { kind: 'stopped', run };
      }
      run = await runWrites.write(run, { attempts: attempt, ...runWrites.lease() });
      const lease = new RunLease(run);
      const answer = await this._try(call, run, lease.lost);
      if ('result' in answer) {
        return { kind: 'done', result: answer.result, run: await lease.end() };
      }
      const next = this._nextOf(call, run, answer.error);
      if ('error' in next) {
        return { kind: 'failed', ...next, run: await lease.end() };
      }
      await retryTool.wait(next.delayMs, AbortSignal.any([sagaDrives.stopping, lease.lost]));
      run = await lease.end();
    }
  }

  /** What follows a failed try: the wait before the next one, or the error the step ends with. */
  private _nextOf<D>(
    { plan, step, kind }: StepCall<D>,
    run: SagaRunRecord<D>,
    error: unknown,
  ): { readonly delayMs: number } | { readonly error: unknown; readonly isRuntime: boolean } {
    const retry = stepTools.retryOf(step);
    const isRetryable = stepTools.isRetryable(step.isRetryable ?? plan.isRetryable, error);
    if (!isRetryable || run.attempts > retry.times) {
      const isTimeOver = error instanceof SagaStepTimeoutError || error instanceof SagaTimeoutError;
      return { error, isRuntime: isRetryable || isTimeOver };
    }
    if (kind === 'run' && stepTools.isPastDeadline(run)) {
      // The run's time is up while the step keeps failing: no more tries, the compensation starts.
      return { error: stepTools.timeoutOf(plan), isRuntime: true };
    }
    const delayMs = retryTool.delayOf(retry, run.attempts);
    log.warn('saga step failed; tried again', {
      saga: plan.fqn,
      id: run.id,
      step: step.name,
      kind,
      attempt: run.attempts,
      delayMs,
      error: errorNameOf(error),
    });
    return { delayMs };
  }

  /** One try: what its command answered, or its error. */
  private async _try<D>(
    call: StepCall<D>,
    run: SagaRunRecord<D>,
    lost: AbortSignal,
  ): Promise<{ readonly result: unknown } | { readonly error: unknown }> {
    const { plan, step, kind } = call;
    const ctx: SagaStepContext = {
      runId: run.id,
      saga: plan.fqn,
      step: step.name,
      key: kind === 'run' ? `${run.id}.${step.name}` : `${run.id}.${step.name}.compensate`,
      attempt: run.attempts,
      results: run.results,
    };
    try {
      const command =
        kind === 'run'
          ? step.run?.(run.data, ctx)
          : // Only steps with a compensation reach here.
            (step.compensate?.(run.data, run.results, ctx) as object);
      if (command === undefined) {
        return { result: null };
      }
      return { result: await this._send(command, { call, run, lost }) };
    } catch (e) {
      return { error: e };
    }
  }

  /**
   * Sends the command in a context whose `callSignal` is aborted at the limit of the try, when the
   * run is lost, or with the caller's own signal. A try past its limit fails only once its command
   * ended, so neither the next try nor the compensation overtakes it; one that ignores the signal
   * for `SETTLE_MS` more is given up.
   */
  private async _send<D>(
    command: object,
    at: {
      readonly call: StepCall<D>;
      readonly run: SagaRunRecord<D>;
      readonly lost: AbortSignal;
    },
  ): Promise<unknown> {
    const limit = this._limitOf(at.call, at.run);
    if (limit !== undefined && limit.ms <= 0) {
      throw limit.error;
    }
    const controller = new AbortController();
    const signals = [controller.signal, at.lost];
    const outer = callSignal.signal;
    if (outer !== undefined) {
      signals.push(outer);
    }
    // The kind of the call stays: it is part of who changed a record (`createdBy`).
    const running = asl.fork(asl.kind ?? 'saga', () => {
      callSignal.set(AbortSignal.any(signals));
      return cqrsCommands.send(command);
    });
    if (
      limit === undefined ||
      limit.ms > MAX_TIMER_MS ||
      !(await timeLimits.outlasts(running, limit.ms))
    ) {
      return running;
    }
    controller.abort(limit.error);
    if (await timeLimits.outlasts(running, SETTLE_MS)) {
      log.error('a try of a saga step is given up while it still runs; it may end after its undo', {
        saga: at.call.plan.fqn,
        id: at.run.id,
        step: at.call.step.name,
        waitedMs: limit.ms + SETTLE_MS,
      });
    }
    throw limit.error;
  }

  /** The time of a try: the step's `timeoutMs`, or what is left of the saga's when shorter. */
  private _limitOf<D>(call: StepCall<D>, run: SagaRunRecord<D>): TryLimit | undefined {
    const { plan, step, kind } = call;
    const ownMs = step.timeoutMs ?? Infinity;
    const leftMs =
      kind === 'run' && run.deadline !== undefined
        ? Date.parse(run.deadline) - Date.now()
        : Infinity;
    if (leftMs < ownMs) {
      return { ms: leftMs, error: stepTools.timeoutOf(plan) };
    }
    return ownMs === Infinity
      ? undefined
      : {
          ms: ownMs,
          error: new SagaStepTimeoutError({ saga: plan.fqn, step: step.name, timeoutMs: ownMs }),
        };
  }
}

/**
 * The calls of the steps.
 * @internal
 */
export const stepCalls = new StepCalls();
