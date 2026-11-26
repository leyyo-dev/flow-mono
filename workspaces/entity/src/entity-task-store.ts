import { Field } from '@leyyo/core';
import {
  Entity,
  Filterable,
  Repo,
  repositories,
  RevisionConflictError,
  type EntityDocument,
} from '@leyyo/entity';
import {
  flowTasks,
  TaskChangedError,
  type FlowTask,
  type TaskActor,
  type TaskPage,
  type TaskStore,
} from '@leyyo/flow-engine';
import { FQN } from './namespace.ts';

/** Where the human tasks are kept on entities. */
export interface EntityTaskStorage {
  /** The entity store, by name; `main` when missing. */
  readonly store?: string;
  /** The collection of the tasks; `flow_tasks` when missing. */
  readonly tasks?: string;
}

const PAGE = 100;

/** A human task as an entity record: the task, and the fields the inbox filters by. */
@Entity(FQN, { softDelete: false })
export class FlowTaskRecord {
  @Field('leyyo.core.PlainText') id!: string;
  @Field('leyyo.core.PlainText') @Filterable() status!: string;
  @Field('string[]') @Filterable() users!: string[];
  @Field('string[]') @Filterable() roles!: string[];
  @Field('string[]') @Filterable() groups!: string[];
  /** When the task opened; `createdAt` is the record's own. */
  @Field('leyyo.core.PlainText') openedAt!: string;
  /** The task as the engine writes it. */
  @Field('unknown') task!: unknown;
}

class TaskRecordRepo extends Repo<FlowTaskRecord> {
  constructor(storage: EntityTaskStorage) {
    super(FlowTaskRecord, {
      ...(storage.store === undefined ? {} : { store: storage.store }),
      collection: storage.tasks ?? 'flow_tasks',
      ids: 'given',
      leyyoOwned: true,
    });
  }
}

/**
 * The human tasks of the engine on entities. A task is one record, written with the record's
 * revision; the inbox is three queries (users, roles, groups) of the open tasks.
 */
class EntityTaskStore implements TaskStore {
  constructor(private readonly _storage: EntityTaskStorage) {}

  async insert(task: FlowTask): Promise<void> {
    await this._repo().insert(this._record(task));
  }

  async find(id: string): Promise<FlowTask | undefined> {
    const doc = await this._repo().find(id);
    return doc === undefined ? undefined : this._taskOf(doc);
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
    const asks: [string, string, readonly string[]][] = [
      ['users', 'includes', [actor.user]],
      ['roles', 'intersects', actor.roles ?? []],
      ['groups', 'intersects', actor.groups ?? []],
    ];
    for (const [name, op, values] of asks) {
      if (values.length === 0) {
        continue;
      }
      for (const task of await this._all([
        { name: 'status', op: 'eq', values: ['open'] },
        { name, op, values: [...values] },
      ])) {
        if (flowTasks.mayAnswer(task, actor)) {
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

  /** Every record that matches, page by page. */
  private async _all(
    where: readonly { name: string; op: string; values: unknown[] }[],
  ): Promise<FlowTask[]> {
    const tasks: FlowTask[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await this._repo().list({ where } as never, {
        limit: PAGE,
        offset,
        isConsistent: true,
      });
      tasks.push(...page.items.map((doc) => this._taskOf(doc)));
      if (page.items.length < PAGE) {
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
    return repositories.find(FlowTaskRecord) ?? new TaskRecordRepo(this._storage);
  }
}

/** The human tasks on entities: `flowTasks.use(entityTaskStore())`. */
export function entityTaskStore(storage: EntityTaskStorage = {}): TaskStore {
  return new EntityTaskStore(storage);
}
