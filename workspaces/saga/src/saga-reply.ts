import { Field } from '@leyyo/core';
import {
  Entity,
  Filterable,
  RecordNotFoundError,
  Repo,
  repositories,
  UniqueConflictError,
} from '@leyyo/entity';
import { FQN } from './namespace.ts';
import { runStore } from './run-store.ts';
import type { SagaRunRecord } from './saga-run.ts';
import type { SagaReply, SagaStep } from './saga.ts';

/**
 * The event of the replies of queued commands (`sagas.reply`), keyed by the job id.
 * @internal
 */
export const REPLY_EVENT = 'leyyo.cqrs.reply';

/** A reply that came before its run waited for it, kept until the run does. */
@Entity(FQN, { softDelete: false })
export class SagaEarlyReply {
  @Field('leyyo.core.PlainText')
  id!: string;
  @Field('unknown')
  reply!: unknown;
  /** When it was kept (ISO 8601); a reply no run took within `SagaSettings.replyKeepMs` is dropped. */
  @Field('leyyo.core.PlainText')
  @Filterable()
  keptAt!: string;
}

class EarlyReplyRepo extends Repo<SagaEarlyReply> {
  constructor() {
    super(SagaEarlyReply, {
      ...(runStore.storage.store === undefined ? {} : { store: runStore.storage.store }),
      collection: `${runStore.storage.collection ?? 'saga_runs'}_replies`,
      ids: 'given',
      leyyoOwned: true,
    });
  }
}

/**
 * The replies of queued commands: what a waiting step takes from one, and the replies that came
 * before their run saved its wait (a worker faster than the write after `send`).
 * @internal
 */
class SagaReplies {
  /** The changes that end a reply wait: its result, or its refusal, which undoes the steps before. */
  changesOf(
    run: SagaRunRecord<object>,
    step: SagaStep<object>,
    reply: SagaReply,
  ): Partial<SagaRunRecord<object>> {
    if (reply.error !== undefined) {
      // A refused command did nothing: only the steps before are undone.
      return {
        status: 'compensating',
        step: run.step - 1,
        error: { step: step.name, name: reply.error.name, message: reply.error.message },
      };
    }
    return {
      status: 'running',
      step: run.step + 1,
      results: {
        ...run.results,
        [step.name]: reply.result === undefined ? null : structuredClone(reply.result),
      },
    };
  }

  /** Keeps a reply nobody waits for yet. */
  async keep(reply: SagaReply): Promise<void> {
    try {
      await this._repo().insert({
        id: reply.jobId,
        reply: JSON.parse(JSON.stringify(reply)),
        keptAt: new Date().toISOString(),
      });
    } catch (e) {
      // The same reply delivered twice: one is kept.
      if (!(e instanceof UniqueConflictError)) {
        throw e;
      }
    }
  }

  /** The kept reply of a job; `undefined` when none came early. */
  async find(jobId: string): Promise<SagaReply | undefined> {
    const found = await this._repo().find(jobId);
    return found === undefined ? undefined : (found['reply'] as SagaReply);
  }

  /** Drops the kept reply of a job, once its run took it. */
  async drop(jobId: string): Promise<void> {
    try {
      await this._repo().remove(jobId);
    } catch (e) {
      // Another pod dropped it first.
      if (!(e instanceof RecordNotFoundError)) {
        throw e;
      }
    }
  }

  /**
   * Drops the replies kept before `before` (ISO 8601) that no run took: replies of jobs no saga
   * waits for. Answers how many; at most `limit` a round.
   */
  async expire(before: string, limit: number): Promise<number> {
    const { items } = await this._repo().list(
      { where: [{ name: 'keptAt', op: 'lt', values: [before] }] } as never,
      { limit, offset: 0, isConsistent: true },
    );
    for (const item of items) {
      await this._repo().remove(item['id'] as string);
    }
    return items.length;
  }

  /** Makes the repository at bootstrap, so the schema plans its collection. */
  prepare(): void {
    this._repo();
  }

  private _repo(): Repo {
    return repositories.find(SagaEarlyReply) ?? new EarlyReplyRepo();
  }
}

/**
 * The replies of queued commands.
 * @internal
 */
export const sagaReplies = new SagaReplies();
