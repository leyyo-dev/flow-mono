import { Field } from '@leyyo/core';
import {
  Entity,
  Filterable,
  RevisionConflictError,
  type EntityDocument,
  type Repo,
} from '@leyyo/entity';
import {
  flowTasks,
  TaskChangedError,
  type FlowTask,
  type TaskActor,
  type TaskPage,
  type TaskStore,
} from '@leyyo/flow-engine';
import { entityRunIsolation } from './entity-run-isolation.ts';
import { FQN } from './leyyo/namespace.ts';
import { ownedRepo, prepareOwnedRepo } from './owned-repo.ts';

/** Where the human tasks are kept on entities. */
export interface EntityTaskStorage {
  /** The record store, by name; `main` when missing. */
  readonly store?: string;
  /** The collection of the tasks; `leyyo_flow_tasks` when missing. */
  readonly tasks?: string;
}

const PAGE = 100;

/** A human task as an entity record: the task, and the fields the inbox filters by. */
@Entity(FQN, { softDelete: false })
export class FlowTaskRecord {
  @Field('leyyo.core.PlainText')
  id!: string;
  @Field('leyyo.core.PlainText')
  @Filterable()
  status!: string;
  @Field('string[]')
  @Filterable()
  users!: string[];
  @Field('string[]')
  @Filterable()
  roles!: string[];
  @Field('string[]')
  @Filterable()
  groups!: string[];
  /** When the task opened; `createdAt` is the record's own. */
  @Field('leyyo.core.PlainText')
  openedAt!: string;
  /** The task as the engine writes it. */
  @Field('unknown')
  task!: unknown;
  /**
   * The isolation values (the tenant) of the run that opened the task; missing for none. A task
   * is answered and listed only in them.
   */
  @Field('unknown')
  isolation?: unknown;
  /** The key of `isolation` (`entityRunIsolation.keyOf`), `''` for none; the inbox filters by it. */
  @Field('string')
  @Filterable()
  isolationKey!: string;
}

/** The record store and the collection of the human tasks. */
function placeOf(storage: EntityTaskStorage): { store?: string | undefined; collection: string } {
  return { store: storage.store, collection: storage.tasks ?? 'leyyo_flow_tasks' };
}

/**
 * The human tasks of the engine on entities. A task is one record, written with the record's
 * revision; the inbox is three queries (users, roles, groups) of the open tasks.
 */
class EntityTaskStore implements TaskStore {
  constructor(private readonly _storage: EntityTaskStorage) {}

  async insert(task: FlowTask): Promise<void> {
    // The task opens in a step of its run, which runs in the run's isolation (`entityRunIsolation`).
    const isolation = entityRunIsolation.capture();
    await this._repo().insert({
      ...this._record(task),
      ...(isolation === undefined ? {} : { isolation }),
      isolationKey: entityRunIsolation.keyOf(isolation),
    });
  }

  /**
   * The task of the id; `undefined` for a task of another isolation than the call's (a caller of
   * another tenant never finds it). A call without isolation values (a job, the system) finds any,
   * but an actor in one only a task opened without them: the tenant of the call may be missing by
   * mistake.
   */
  async find(
    id: string,
    options: { readonly isActor?: boolean } = {},
  ): Promise<FlowTask | undefined> {
    const doc = await this._repo().find(id);
    const own = entityRunIsolation.keyOf(entityRunIsolation.capture());
    const isAny = own === '' && options.isActor !== true;
    if (doc === undefined || (!isAny && (doc['isolationKey'] ?? '') !== own)) {
      return undefined;
    }
    return this._taskOf(doc);
  }

  async update(task: FlowTask): Promise<FlowTask> {
    const changes = this._without(this._record(task), 'id');
    try {
      return this._taskOf(await this._repo().update(task.id, changes, { revision: task.revision }));
    } catch (e) {
      if (e instanceof RevisionConflictError) {
        throw new TaskChangedError({ id: task.id, revision: task.revision });
      }
      throw e;
    }
  }

  async findOpen(
    actor: TaskActor,
    page: { readonly limit: number; readonly offset: number },
  ): Promise<TaskPage> {
    const found = new Map<string, FlowTask>();
    // Only the tasks of the caller's isolation: a role of tenant A is never a role of tenant B. A
    // call without isolation values lists those opened without them; a task written before the key
    // existed has none, so these are told apart here, not in the query.
    const isolationKey = entityRunIsolation.keyOf(entityRunIsolation.capture());
    const inIsolation =
      isolationKey === '' ? [] : [{ name: 'isolationKey', op: 'eq', values: [isolationKey] }];
    const asks: [string, string, readonly string[]][] = [
      ['users', 'includes', [actor.user]],
      ['roles', 'intersects', actor.roles ?? []],
      ['groups', 'intersects', actor.groups ?? []],
    ];
    for (const [name, op, values] of asks) {
      if (values.length === 0) {
        continue;
      }
      for (const { task, key } of await this._all([
        { name: 'status', op: 'eq', values: ['open'] },
        ...inIsolation,
        { name, op, values: [...values] },
      ])) {
        if (key === isolationKey && flowTasks.mayAnswer(task, actor)) {
          found.set(task.id, task);
        }
      }
    }
    const open = [...found.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      items: open.slice(page.offset, page.offset + page.limit),
      pagination: { limit: page.limit, offset: page.offset, total: open.length },
    };
  }

  /**
   * Every record that matches, page by page in the order of the ids. A page goes on after the
   * last record read (the page token of the list, a keyset), never at an offset: a task answered
   * meanwhile pulls no later task past the loop. No page is counted (`shouldCount: false`).
   */
  private async _all(
    where: readonly { name: string; op: string; values: unknown[] }[],
  ): Promise<{ readonly task: FlowTask; readonly key: string }[]> {
    const tasks: { task: FlowTask; key: string }[] = [];
    let pageToken: string | undefined;
    for (;;) {
      const page = await this._repo().list(
        { where: [...where], orderBy: [{ name: 'id', direction: 'asc' }] } as never,
        {
          limit: PAGE,
          isConsistent: true,
          shouldCount: false,
          ...(pageToken === undefined ? {} : { pageToken }),
        },
      );
      tasks.push(
        ...page.items.map((doc) => ({
          task: this._taskOf(doc),
          key: (doc['isolationKey'] as string | null | undefined) ?? '',
        })),
      );
      pageToken = page.pagination.nextPageToken;
      if (page.pagination.more !== true || pageToken === undefined) {
        return tasks;
      }
    }
  }

  private _record(task: FlowTask): EntityDocument {
    const body = this._without(task as unknown as EntityDocument, 'revision');
    return {
      id: task.id,
      status: task.status,
      users: [...(task.assignees.users ?? [])],
      roles: [...(task.assignees.roles ?? [])],
      groups: [...(task.assignees.groups ?? [])],
      openedAt: task.createdAt,
      task: body,
    };
  }

  /** A copy of the object without one of its keys. */
  private _without(value: EntityDocument, key: string): EntityDocument {
    return Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
  }

  private _taskOf(doc: EntityDocument): FlowTask {
    return { ...(doc['task'] as Omit<FlowTask, 'revision'>), revision: doc['_revision'] as number };
  }

  private _repo(): Repo {
    return ownedRepo(FlowTaskRecord, placeOf(this._storage));
  }
}

/**
 * Makes the repository of the human tasks, so the schema step plans its collection.
 * @throws {DeveloperError} `leyyo.flow.entity.second-place` when they are kept elsewhere already.
 * @internal
 */
export function prepareTasks(storage: EntityTaskStorage): void {
  prepareOwnedRepo(FlowTaskRecord, placeOf(storage));
}

/**
 * The human tasks on entities; `FlowTaskEntity` attaches them.
 * @internal
 */
export function entityTaskStore(storage: EntityTaskStorage = {}): TaskStore {
  return new EntityTaskStore(storage);
}
