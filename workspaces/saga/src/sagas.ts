import { sagaIsolation } from './saga-isolation.ts';
import { randomUUID } from 'node:crypto';
import { BaseError, DeveloperError, logger, settings, testResets } from '@leyyo/core';
import { flowRecoveries, type FlowDelayer } from '@leyyo/flow';
import {
  entityNames,
  RecordNotFoundError,
  RevisionConflictError,
  UniqueConflictError,
  type Repo,
} from '@leyyo/entity';
import { retryTool } from '@leyyo/util-retry';
import { sagaDriver, type SagaPlan } from './driver.ts';
import { runStore, type SagaStorage } from './run-store.ts';
import type { SagaRunRecord } from './saga-run.ts';
import { sagaDelayer } from './saga-delayer.ts';
import { SagaOperations } from './saga-operations.ts';
import { SagaWaits } from './saga-waits.ts';
import { SagaSettings } from './saga.settings.ts';
import type { Saga, SagaReply, SagaSpec, SagaStartOptions, SagaStep, SagaTopics } from './saga.ts';
import { REPLY_EVENT, sagaReplies } from './saga-reply.ts';

/** The sagas of the process: `sagas.define({ fqn, steps })`. */
export interface Sagas {
  /**
   * Defines a saga; call it once per FQN, at import.
   * @throws {DeveloperError} `leyyo.flow.saga.invalid-fqn` for an FQN whose topics a broker refuses,
   * `leyyo.flow.saga.no-steps`, `leyyo.flow.saga.invalid-step` (name, run, compensate, timeoutMs, a name
   * given twice), `leyyo.util.retry.invalid-options` for a wrong `retry`, `leyyo.flow.saga.duplicate`
   * for an FQN defined before.
   */
  define<D extends object>(spec: SagaSpec<D>): Saga<D>;
  /** The saga with the FQN, or `undefined`. */
  find(fqn: string): Saga<object> | undefined;
  /** The FQNs of the sagas defined, in order. */
  readonly fqns: readonly string[];
  /**
   * Attaches the store of the runs (the record store, the collection, the outbox) under `name`;
   * `SagaRunEntity.attach()` calls it, before the application starts. The sagas keep their runs in
   * one store, `main`.
   * @throws {DeveloperError} `leyyo.flow.saga.unknown-store` for another name,
   * `leyyo.flow.saga.name-taken` for a second `main`, `leyyo.flow.saga.late-attach` once the
   * repository of the runs exists.
   */
  attach(name: string, storage: SagaStorage): void;
  /**
   * The repository of the runs of every saga, made at its first use: to list the `failed` runs a
   * person has to look at, for instance. The runs are no isolated entity: it reads the runs of
   * every tenant, so a list shown to a tenant filters by `isolation` itself (`find` does).
   */
  readonly runs: Repo<SagaRunRecord>;
  /**
   * One round of the recovery: takes over the runs of the sagas defined here that are `running`
   * or `compensating` and whose lease ran out (their driver died or stopped), at most
   * `SagaSettings.batchSize`, and drives each to its end; answers how many it took over. A run
   * another pod took first is left to it. `FlowHost` of `@leyyo/flow` runs it at start and every
   * `FlowSettings.intervalMs`, with the recoveries of the other kinds of flow runs.
   */
  recover(now?: Date, signal?: AbortSignal): Promise<number>;
  /**
   * Whether an error of a step is a runtime failure, worth another try: not a `DeveloperError`, and
   * no 4xx status but 408 and 429 (a timeout, a 5xx error such as `ServiceUnavailableError`, an
   * error without a status). A 4xx error is a refusal of the business (`ValidationError`, a
   * `ConflictError`, ...): the compensation starts at once.
   */
  isRetryable(error: unknown): boolean;
  /**
   * Goes on with the runs waiting for the event with the key (`waitFor` of a step); the data is
   * the step's result. Answers how many runs went on.
   */
  signal(event: string, key: string, data?: unknown): Promise<number>;
  /**
   * Goes on with the run waiting for the reply of a queued command (`awaitReply` of a step): its
   * result is the step's result, its refusal undoes the steps before. Answers how many runs went
   * on; a reply that comes before its run saved the wait is kept and taken by the run when it
   * does (answering 0 here). `cqrsQueueReplies('payments.replies', (reply) => sagas.reply(reply))`.
   */
  reply(reply: SagaReply): Promise<number>;
  /**
   * Ends the wait of a run and its deadline when they are due at `at` (ISO 8601; now by default):
   * what the delayer calls. A wait that timed out undoes the completed steps
   * (`SagaWaitTimeoutError`), a deadline too (`SagaTimeoutError`).
   */
  wake(runId: string, at?: string): Promise<SagaRunRecord | undefined>;
  /**
   * Tries the compensation of a `failed` run again, from the step where it stopped, and drives it
   * to its end; answers the run as it ended. It runs in the call of the person who asks, so a run
   * stopped because a resumed step was not authorized is undone with that person's rights.
   * @throws {RecordNotFoundError} also for a run of another isolation (tenant) than the call's.
   * @throws {SagaRunNotFailedError} for a run that is not failed.
   */
  retryCompensation(id: string): Promise<SagaRunRecord>;
  /**
   * Closes a `failed` run as handled by a person (`closedAt`, an optional note); it stays failed.
   * @throws {RecordNotFoundError} also for a run of another isolation (tenant) than the call's.
   * @throws {SagaRunNotFailedError} for a run that is not failed or closed.
   */
  close(id: string, note?: string): Promise<SagaRunRecord>;
  /** Attaches the delayer of the waits and deadlines; timers of this process by default. */
  use(parts: { readonly delayer?: FlowDelayer }): void;
  /** Forgets the sagas and the storage. Only for tests. */
  $testReset(): void;
}

/** A segment of a topic: lowercase kebab-case. */
const SEGMENT = '[a-z0-9]+(-[a-z0-9]+)*';
const TOPIC_KEY = new RegExp(`^${SEGMENT}(\\.${SEGMENT})+$`);
const STEP_NAME = new RegExp(`^${SEGMENT}$`);

const sagaLog = logger.named('leyyo.flow.saga.Saga');
const sagasLog = logger.named('leyyo.flow.saga.Sagas');

/** A defined saga. */
class SagaImpl<D extends object> implements Saga<D> {
  readonly fqn: string;
  readonly steps: readonly string[];
  readonly topics: SagaTopics;
  readonly spec: SagaSpec<D>;
  /** What the driver runs. */
  readonly plan: SagaPlan<D>;

  constructor(spec: SagaSpec<D>, topicKey: string, isRetryable: (error: unknown) => boolean) {
    this.fqn = spec.fqn;
    this.spec = spec;
    this.steps = Object.freeze(spec.steps.map((s) => s.name));
    this.topics = Object.freeze({
      completed: `${topicKey}.completed`,
      compensated: `${topicKey}.compensated`,
      failed: `${topicKey}.failed`,
    });
    this.plan = {
      fqn: spec.fqn,
      topicKey,
      steps: [...spec.steps],
      isRetryable,
      ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
    };
  }

  async start(data: D, options: SagaStartOptions = {}): Promise<SagaRunRecord<D>> {
    const repo = runStore.repo();
    const id = options.id ?? randomUUID();
    const isolation = sagaIsolation.capture();
    let run: SagaRunRecord<D>;
    try {
      run = (await repo.insert({
        id,
        saga: this.fqn,
        status: 'running',
        step: 0,
        steps: [...this.steps],
        data,
        ...(isolation === undefined ? {} : { isolation }),
        results: {},
        attempts: 0,
        owner: runStore.owner,
        leaseUntil: new Date(
          Date.now() + Math.max(1, settings.get(SagaSettings).leaseMs),
        ).toISOString(),
        ...(this.plan.timeoutMs === undefined
          ? {}
          : { deadline: new Date(Date.now() + this.plan.timeoutMs).toISOString() }),
      })) as SagaRunRecord<D>;
    } catch (e) {
      if (!(e instanceof UniqueConflictError) || e.params['field'] !== 'id') {
        throw e;
      }
      // Started before: the run answers as it is, never started twice.
      const found = await repo.get(id);
      sagaIsolation.refuseForeign(found, this.fqn);
      if (found.saga !== this.fqn) {
        throw new DeveloperError(
          'leyyo.flow.saga.id-taken',
          `The id ${id} is a run of the saga ${found.saga}, not of ${this.fqn}`,
          {
            id,
            saga: this.fqn,
            other: found.saga,
            hint: 'The runs of every saga share one collection, so an id names one run of one saga.',
            fix: `Give the run an id of its own, e.g. with the saga in it: \`place-order-\${orderId}\`.`,
          },
        );
      }
      return found as SagaRunRecord<D>;
    }
    sagaLog.info('saga started', { saga: this.fqn, id });
    if (run.deadline !== undefined) {
      await sagaDelayer.schedule(run.id, run.deadline);
    }
    return sagaDriver.drive(this.plan, run);
  }

  async find(id: string): Promise<SagaRunRecord<D> | undefined> {
    const found = (await runStore.repo().find(id)) as SagaRunRecord<D> | undefined;
    // Read by id in the call's isolation: a run of another tenant is missing.
    return found?.saga === this.fqn && sagaIsolation.isOwn(found) ? found : undefined;
  }
}

class SagasImpl implements Sagas {
  private readonly _defs = new Map<string, SagaImpl<object>>();
  private readonly _waits = new SagaWaits(
    (fqn) => this._defs.get(fqn)?.plan,
    () => this.fqns,
  );

  private readonly _operations = new SagaOperations((fqn) => this._defs.get(fqn)?.plan);

  constructor() {
    sagaDelayer.onWake((runId, at) => this.wake(runId, at));
  }

  retryCompensation(id: string): Promise<SagaRunRecord> {
    return this._operations.retryCompensation(id);
  }

  close(id: string, note?: string): Promise<SagaRunRecord> {
    return this._operations.close(id, note);
  }

  async reply(reply: SagaReply): Promise<number> {
    const count = await this._waits.signal(REPLY_EVENT, reply.jobId, reply);
    if (count > 0) {
      return count;
    }
    // The run may not have saved its wait yet (a worker faster than the write after the send):
    // the reply is kept, the run takes it once it waits, and a second try finds a run that just did.
    await sagaReplies.keep(reply);
    const late = await this._waits.signal(REPLY_EVENT, reply.jobId, reply);
    if (late > 0) {
      await sagaReplies.drop(reply.jobId);
    }
    return late;
  }

  signal(event: string, key: string, data?: unknown): Promise<number> {
    return this._waits.signal(event, key, data);
  }

  wake(runId: string, at = new Date().toISOString()): Promise<SagaRunRecord | undefined> {
    return this._waits.wake(runId, at);
  }

  use(parts: { readonly delayer?: FlowDelayer }): void {
    if (parts.delayer !== undefined) {
      sagaDelayer.use(parts.delayer);
    }
  }

  get fqns(): readonly string[] {
    return [...this._defs.keys()];
  }

  get runs(): Repo<SagaRunRecord> {
    return runStore.repo();
  }

  define<D extends object>(spec: SagaSpec<D>): Saga<D> {
    const topicKey = this._topicKey(spec.fqn);
    // Checked as given: a caller without types may pass anything.
    const steps = spec.steps as readonly SagaStep<D>[] | undefined;
    if (steps === undefined || steps.length === 0) {
      throw new DeveloperError('leyyo.flow.saga.no-steps', `The saga ${spec.fqn} has no steps`, {
        saga: spec.fqn,
        hint: 'A saga runs its steps in order; without one it would do nothing.',
        fix: "Give the steps: sagas.define({ fqn, steps: [{ name: 'reserve-stock', run: (data) => ... }] }).",
      });
    }
    const timeoutMs = spec.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) {
      throw new DeveloperError(
        'leyyo.flow.saga.invalid-timeout',
        `The timeoutMs of the saga ${spec.fqn} is not a whole number from 1`,
        {
          saga: spec.fqn,
          hint: 'A run past its timeoutMs is undone; the limit is in milliseconds.',
          fix: 'Give timeoutMs as a whole number of milliseconds from 1, or leave it out.',
        },
      );
    }
    const names = new Set<string>();
    for (const step of steps) {
      this._checkStep(spec.fqn, step, names);
    }
    if (this._defs.has(spec.fqn)) {
      throw new DeveloperError(
        'leyyo.flow.saga.duplicate',
        `The saga ${spec.fqn} is defined already`,
        {
          saga: spec.fqn,
          hint: 'The runs of a saga are found by its FQN; two definitions would leave it unclear which steps a run takes.',
          fix: 'Define each saga once, at import of its module; give another flow an FQN of its own.',
        },
      );
    }
    const saga = new SagaImpl(spec, topicKey, (e) => this.isRetryable(e));
    this._defs.set(spec.fqn, saga as unknown as SagaImpl<object>);
    return saga;
  }

  find(fqn: string): Saga<object> | undefined {
    return this._defs.get(fqn);
  }

  attach(name: string, storage: SagaStorage): void {
    if (name !== 'main') {
      throw new DeveloperError(
        'leyyo.flow.saga.unknown-store',
        `The sagas keep their runs in the store main, not ${name}`,
        {
          name,
          hint: 'Every saga writes its runs to one store: a run is found, taken over and recovered there by any pod.',
          fix: "Attach it as main: SagaRunEntity.create().configure({ store: '...' }).attach(); the record store it names may have any name.",
        },
      );
    }
    runStore.attach(storage);
  }

  async recover(now = new Date(), signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const batchSize = Math.min(100, Math.max(1, settings.get(SagaSettings).batchSize));
    // Kept replies expire also in a process that only hands replies on and defines no saga.
    const keepMs = Math.max(1, settings.get(SagaSettings).replyKeepMs);
    await sagaReplies.expire(new Date(now.getTime() - keepMs).toISOString(), batchSize);
    const fqns = this.fqns;
    signal?.throwIfAborted();
    if (fqns.length === 0) {
      return 0;
    }
    const repo = runStore.repo();
    const { items } = await repo.list(
      {
        where: [
          { name: 'saga', op: 'in', values: [...fqns] },
          { name: 'status', op: 'in', values: ['running', 'compensating'] },
          { name: 'leaseUntil', op: 'lt', values: [now.toISOString()] },
        ],
        orderBy: [{ name: 'leaseUntil', direction: 'asc' }],
      },
      { limit: batchSize, isConsistent: true },
    );
    let count = 0;
    for (const run of items) {
      signal?.throwIfAborted();
      const saga = this._defs.get(run.saga);
      if (saga === undefined || sagaDriver.isDriving(run.id)) {
        continue;
      }
      let claimed: SagaRunRecord<object>;
      try {
        claimed = (await repo.update(
          run.id,
          {
            owner: runStore.owner,
            leaseUntil: new Date(
              Date.now() + Math.max(1, settings.get(SagaSettings).leaseMs),
            ).toISOString(),
          },
          { revision: run._revision },
        )) as SagaRunRecord<object>;
      } catch (e) {
        // Another pod took it first.
        if (e instanceof RevisionConflictError || e instanceof RecordNotFoundError) {
          continue;
        }
        throw e;
      }
      sagasLog.info('saga run taken over', { saga: run.saga, id: run.id, from: run.owner });
      count++;
      try {
        await sagaDriver.resume(saga.plan, claimed);
      } catch (e) {
        // Its lease runs out again; a later round takes it.
        sagasLog.warn('a saga run taken over stopped with an error', BaseError.cast(e), {
          saga: run.saga,
          id: run.id,
        });
      }
    }
    return count + (await this._waits.recover(now, signal));
  }

  isRetryable(error: unknown): boolean {
    if (error instanceof DeveloperError) {
      return false;
    }
    if (error instanceof BaseError) {
      const status = error.params['$status'];
      if (typeof status === 'number' && status >= 400 && status < 500) {
        return status === 408 || status === 429;
      }
    }
    return true;
  }

  $testReset(): void {
    this._defs.clear();
    runStore.$testReset();
    sagaDelayer.$testReset();
  }

  /**
   * The FQN as a topic key (`velo.sales.PlaceOrder` -> `velo.sales.place-order`).
   * @throws {DeveloperError} `leyyo.flow.saga.invalid-fqn`.
   */
  private _topicKey(fqn: unknown): string {
    const key = typeof fqn === 'string' ? entityNames.key(fqn) : '';
    if (TOPIC_KEY.test(key) && !key.startsWith('leyyo.')) {
      return key;
    }
    throw new DeveloperError('leyyo.flow.saga.invalid-fqn', `${String(fqn)} cannot name a saga`, {
      saga: String(fqn),
      hint: 'The end events of a saga go to topics made of its FQN ({saga}.completed); a topic is dotted lowercase kebab-case after the parts are split at their capitals, and leyyo. is kept for Leyyo itself.',
      fix: "Name the saga after your own domain, letters and digits in two parts at least: FQN.of('PlaceOrder') of the scope velo.sales.",
    });
  }

  /** Whether a `waitFor` is missing or whole: an event topic, a key function, a timeout from 1. */
  private _isWait<D>(wait: SagaStep<D>['waitFor']): boolean {
    if (wait === undefined) {
      return true;
    }
    const { timeoutMs } = wait;
    return (
      typeof wait.event === 'string' &&
      TOPIC_KEY.test(wait.event) &&
      typeof wait.key === 'function' &&
      (timeoutMs === undefined || (Number.isSafeInteger(timeoutMs) && timeoutMs >= 1))
    );
  }

  /** The first optional field of a step that is wrong, or `undefined`. */
  private _wrongOptionOf<D>(
    step: SagaStep<D>,
    hasRun: boolean,
  ): 'awaitReply' | 'compensate' | 'timeoutMs' | 'isRetryable' | undefined {
    if (step.awaitReply !== undefined && (!hasRun || !this._isReplyWait(step.awaitReply))) {
      return 'awaitReply';
    }
    if (step.compensate !== undefined && typeof step.compensate !== 'function') {
      return 'compensate';
    }
    const { timeoutMs } = step;
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) {
      return 'timeoutMs';
    }
    return step.isRetryable !== undefined && typeof step.isRetryable !== 'function'
      ? 'isRetryable'
      : undefined;
  }

  /** A reply wait: an object with no timeout or a whole number of milliseconds from 1. */
  private _isReplyWait(wait: unknown): boolean {
    if (typeof wait !== 'object' || wait === null) {
      return false;
    }
    const { timeoutMs } = wait as { timeoutMs?: unknown };
    return (
      timeoutMs === undefined || (Number.isSafeInteger(timeoutMs) && (timeoutMs as number) >= 1)
    );
  }

  /**
   * Checks one step of a saga.
   * @throws {DeveloperError} `leyyo.flow.saga.invalid-step`, `leyyo.util.retry.invalid-options`.
   */
  private _checkStep<D>(saga: string, step: SagaStep<D>, names: Set<string>): void {
    const fail = (
      field: 'name' | 'run' | 'waitFor' | 'awaitReply' | 'compensate' | 'timeoutMs' | 'isRetryable',
    ): never => {
      // The fix of each field is written here as it is, so leyyo/site's catalog reads every choice.
      throw new DeveloperError(
        'leyyo.flow.saga.invalid-step',
        `Invalid ${field} in a step of the saga ${saga}`,
        {
          saga,
          step: typeof step.name === 'string' ? step.name : undefined,
          field,
          hint: 'A run keeps the results of its steps by name and runs each step through its command.',
          fix:
            field === 'name'
              ? "Give the step a kebab-case name that no other step of the saga has, such as 'reserve-stock'."
              : field === 'run'
                ? 'Give run as a function of the data and the context that answers a command, or waitFor instead, never both.'
                : field === 'waitFor'
                  ? "Give waitFor as { event: 'velo.payments.transfer-received', key: (data) => data.orderId, timeoutMs? }, without run."
                  : field === 'awaitReply'
                    ? 'Give awaitReply as { timeoutMs? } on a step with run whose command goes through a queue with a reply.'
                    : field === 'compensate'
                      ? 'Give compensate as a function that answers a command, or leave it out.'
                      : field === 'timeoutMs'
                        ? 'Give timeoutMs as a whole number of milliseconds from 1, or leave it out.'
                        : 'Give isRetryable as a function of the error, or leave it out.',
        },
      );
    };
    if (typeof step.name !== 'string' || !STEP_NAME.test(step.name)) {
      fail('name');
    }
    if (names.has(step.name)) {
      fail('name');
    }
    names.add(step.name);
    const hasRun = typeof step.run === 'function';
    if (hasRun === (step.waitFor !== undefined) || !this._isWait(step.waitFor)) {
      fail(step.waitFor === undefined ? 'run' : 'waitFor');
    }
    const wrong = this._wrongOptionOf(step, hasRun);
    if (wrong !== undefined) {
      fail(wrong);
    }
    if (step.retry !== undefined) {
      retryTool.check(step.retry);
    }
  }
}

/** The sagas of the process. */
export const sagas: Sagas = new SagasImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.flow.saga.definitions', () => {
  sagas.$testReset();
});

// FlowHost of @leyyo/flow takes over the runs of the sagas whose driver died.
flowRecoveries.register('leyyo.flow.saga', (now, signal) => sagas.recover(now, signal));
