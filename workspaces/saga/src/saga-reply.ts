import { createHash } from 'node:crypto';
import { asl, Field, logger } from '@leyyo/core';
import {
  Entity,
  Filterable,
  RecordNotFoundError,
  Repo,
  repositories,
  UniqueConflictError,
} from '@leyyo/entity';
import { FQN } from './leyyo/namespace.ts';
import { runStore } from './run-store.ts';
import { sagaIsolation } from './saga-isolation.ts';
import type { SagaRunRecord } from './saga-run.ts';
import type { SagaReply, SagaStep } from './saga.ts';

/**
 * The event of the replies of queued commands (`sagas.reply`), keyed by the job id.
 * @internal
 */
export const REPLY_EVENT = 'leyyo.cqrs.reply';

const log = logger.named(FQN.of('SagaReplies'));

/** A reply or an event that came before its run waited for it, kept until the run does. */
@Entity(FQN, { softDelete: false })
export class SagaEarlyReply {
  @Field('leyyo.core.PlainText')
  id!: string;
  @Field('unknown')
  reply!: unknown;
  /** When it was kept (ISO 8601); one no run took within `SagaSettings.replyKeepMs` is dropped. */
  @Field('leyyo.core.PlainText')
  @Filterable()
  keptAt!: string;
}

class EarlyReplyRepo extends Repo<SagaEarlyReply> {
  constructor() {
    super(SagaEarlyReply, {
      ...(runStore.storage.store === undefined ? {} : { store: runStore.storage.store }),
      collection: `${runStore.storage.collection ?? 'leyyo_saga_runs'}_replies`,
      ids: 'given',
      leyyoOwned: true,
    });
  }
}

/** What was kept for the wait of a run: its id, and the changes that end the wait with it. */
interface KeptAnswer {
  readonly id: string;
  readonly changes: Partial<SagaRunRecord<object>>;
}

/**
 * The replies of queued commands: what a waiting step takes from one, and the replies that came
 * before their run saved its wait (a worker faster than the write after `send`).
 * @internal
 */
class SagaReplies {
  /**
   * The changes that end a wait: the result of the reply (or the data of the event) as the step's
   * result, or a refusal, which undoes the steps before.
   */
  changesOf(
    run: SagaRunRecord<object>,
    step: SagaStep<object>,
    reply: Pick<SagaReply, 'result' | 'error'>,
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

  /**
   * What was kept for the wait of a run's step, a reply or an event; `undefined` for nothing.
   * `waitKey` is the run's, or the one it is about to wait with.
   */
  async findFor(
    run: SagaRunRecord<object>,
    step: SagaStep<object>,
    waitKey: string,
  ): Promise<KeptAnswer | undefined> {
    const [event, key] = JSON.parse(waitKey) as [string, string];
    if (event !== REPLY_EVENT) {
      const kept = await this._findEvent(run, event, key);
      return kept === undefined
        ? undefined
        : { id: kept.id, changes: this.changesOf(run, step, { result: kept.data }) };
    }
    const found = await this._read(key);
    return found === undefined
      ? undefined
      : { id: key, changes: this.changesOf(run, step, found['reply'] as SagaReply) };
  }

  /** Keeps an event nobody waits for yet; the latest one of its key replaces the one before. */
  async keepEvent(event: string, key: string, data: unknown): Promise<void> {
    const id = this._eventId(event, key, sagaIsolation.capture());
    const reply = JSON.parse(JSON.stringify({ data: data ?? null })) as unknown;
    const keptAt = new Date().toISOString();
    try {
      await this._repo().insert({ id, reply, keptAt });
    } catch (e) {
      if (!(e instanceof UniqueConflictError)) {
        throw e;
      }
      await this._repo().update(id, { reply, keptAt });
    }
  }

  /**
   * The event kept for a run: of its own tenant, or of a call without one (a webhook). One kept
   * before the run started is of an earlier run with the same key, never this one's: no margin for
   * the clocks of two pods, since a run that takes another one's payment is worse than one that
   * waits for its own.
   */
  private async _findEvent(
    run: SagaRunRecord<object>,
    event: string,
    key: string,
  ): Promise<{ readonly id: string; readonly data: unknown } | undefined> {
    const ids = new Set([
      this._eventId(event, key, run.isolation),
      this._eventId(event, key, undefined),
    ]);
    for (const id of ids) {
      const found = await this._read(id);
      if (found !== undefined && (found['keptAt'] as string) >= run.createdAt) {
        return { id, data: (found['reply'] as { data: unknown }).data };
      }
    }
    return undefined;
  }

  /** A kept record, read in a context of its own: it may come after the memo of this call read none. */
  private _read(id: string): Promise<Readonly<Record<string, unknown>> | undefined> {
    return asl.run('saga', () => this._repo().find(id));
  }

  /** Drops the kept event a signal found its run for after all. */
  dropEvent(event: string, key: string): Promise<void> {
    return this.drop(this._eventId(event, key, sagaIsolation.capture()));
  }

  /** Short and of one form whatever the event and its key are. */
  private _eventId(
    event: string,
    key: string,
    isolation: Readonly<Record<string, string>> | undefined,
  ): string {
    const text = JSON.stringify([event, key, sagaIsolation.keyOf(isolation)]);
    return `event-${createHash('sha256').update(text).digest('hex')}`;
  }

  /** Drops the kept reply of a job, or a kept event, once its run took it. */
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
   * waits for; at most `limit` a round. A failure is logged and left to the next round: the runs
   * to recover come after it.
   */
  async expire(before: string, limit: number): Promise<void> {
    try {
      const { items } = await this._repo().list(
        { where: [{ name: 'keptAt', op: 'lt', values: [before] }] } as never,
        { limit, offset: 0, isConsistent: true },
      );
      for (const item of items) {
        await this.drop(item['id'] as string);
      }
    } catch (e) {
      log.warn('the replies no run took could not be dropped; the next round tries again', e);
    }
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
