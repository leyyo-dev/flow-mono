import { AsyncLocalStorage } from 'node:async_hooks';
import { DeveloperError, Fqn, getFqn, logger, type AnyClass } from '@leyyo/core';
import { DelayedJob, delayedJobs, type DelayedJobContext } from '@leyyo/delayed';
import { EntityDelayedJob, recordTies, type TiedJobData } from '@leyyo/delayed-entity';
import {
  entityContext,
  repositories,
  type EntityDocument,
  type InsertOptions,
  type RecordOutboxEvent,
  type Repo,
  type StoredRecord,
} from '@leyyo/entity';
import {
  stateMachines,
  TransitionNotAllowedError,
  TransitionRefusedError,
  type StateMachine,
  type TransitionResult,
} from '@leyyo/flow-fsm';
import { StateChangeDeniedError } from './errors/state-change-denied.error.ts';
import { FQN } from './namespace.ts';
import type {
  BindOptions,
  EntityMachine,
  EntityMachines,
  MovedEventData,
  MoveInput,
  SendInput,
} from './types.ts';

const log = logger.named('leyyo.flow.entity.EntityMachines');

/** A topic of the caller's own: dotted lowercase kebab-case, two parts at least, not `leyyo.`. */
const TOPIC = /^(?!leyyo\.)[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)+$/;

/** Set while a machine writes the state field, so `checkUpdate` lets that write through. */
const moving = new AsyncLocalStorage<true>();

/** The data of a timeout job: the machine, the record and the state it waits in. */
type TimeoutData = {
  readonly machine: string;
  readonly id: string;
  readonly state: string;
  /** The isolation values of an isolated record, which the job reads and writes it in. */
  readonly isolation?: Readonly<Record<string, string>>;
} & TiedJobData;

/** What a save writes besides the result of the machine. */
interface SaveOptions {
  readonly revision: number;
  readonly event?: string;
  readonly cause?: 'timeout';
  readonly trigger?: string;
}

class EntityMachineImpl<
  S extends string,
  D extends object,
  V extends string,
> implements EntityMachine<S, D, V> {
  constructor(
    readonly machine: StateMachine<S, D, string, string, string, V>,
    readonly entity: AnyClass,
    readonly field: keyof D & string,
    readonly topic: string,
  ) {}

  async create(input: Partial<D>, options?: InsertOptions): Promise<StoredRecord<D>> {
    const given = (input as Record<string, unknown>)[this.field];
    const state = given === undefined ? this.machine.initial : (given as S);
    if (!(this.machine.states as readonly string[]).includes(state)) {
      throw new TransitionNotAllowedError({ machine: this.machine.name, from: '(new)', to: state });
    }
    const doc = await moving.run(true, () =>
      this._repo().insert({ ...input, [this.field]: state }, options),
    );
    await this._schedule(doc as D, state, this._repo().identity(doc).isolation);
    return doc as StoredRecord<D>;
  }

  async move(id: string, input: MoveInput<S>): Promise<StoredRecord<D>> {
    const current = await this._read(id);
    const result = await this.machine.transition({
      from: this._stateOf(current),
      to: input.to,
      doc: current as D,
      payload: input.payload,
    });
    return this._save(current, result, { revision: input.revision ?? this._revisionOf(current) });
  }

  async send(id: string, input: SendInput<V>): Promise<StoredRecord<D>> {
    const current = await this._read(id);
    const result = await this.machine.send({
      event: input.event,
      from: this._stateOf(current),
      doc: current as D,
      payload: input.payload,
    });
    return this._save(current, result, {
      revision: input.revision ?? this._revisionOf(current),
      event: input.event,
    });
  }

  checkUpdate(next: D, current: D): void {
    const before = (current as Record<string, unknown>)[this.field];
    const after = (next as Record<string, unknown>)[this.field];
    if (before !== after && moving.getStore() !== true) {
      throw new StateChangeDeniedError({
        entity: getFqn(this.entity) ?? this.entity.name,
        id: (current as Record<string, unknown>)['id'],
        field: this.field,
        from: before,
        to: after,
      });
    }
  }

  /** Fires the timeout of `state` on the record, when it is still there; for the timeout job. */
  async fire(id: string, state: string): Promise<void> {
    const current = await this._read(id);
    if (this._stateOf(current) !== state) {
      return;
    }
    let result: TransitionResult<S, D> & { readonly trigger?: string };
    try {
      result = await this.machine.fireTimeout({ state: state as S, doc: current as D });
    } catch (e) {
      if (e instanceof TransitionRefusedError) {
        log.info('a timeout was refused by the guard of its move; nothing changed', {
          machine: this.machine.name,
          id,
          state,
        });
        return;
      }
      throw e;
    }
    await this._save(current, result, {
      revision: this._revisionOf(current),
      cause: 'timeout',
      ...(result.trigger === undefined ? {} : { trigger: result.trigger }),
    });
  }

  /**
   * Writes the result: the changed fields and the new state with the revision read, the moved
   * event and the trigger in the outbox of the same write. The timeout of a new state is scheduled
   * first: if the write then fails, its job is skipped, since the record did not move.
   */
  private async _save(
    current: EntityDocument,
    result: TransitionResult<S, D>,
    options: SaveOptions,
  ): Promise<StoredRecord<D>> {
    const id = String(current['id']);
    const { from, to } = result;
    const isMove = from !== to;
    if (isMove) {
      await this._schedule({ ...result.doc, id }, to, this._repo().identity(current).isolation);
    }
    const { changes, unset } = this._diff(current, result.doc as EntityDocument);
    const events: RecordOutboxEvent[] = [];
    if (isMove) {
      const data: MovedEventData = {
        id,
        from,
        to,
        ...(options.event === undefined ? {} : { event: options.event }),
        ...(options.cause === undefined ? {} : { cause: options.cause }),
      };
      events.push({ topic: this.topic, data: { ...data } });
    }
    if (options.trigger !== undefined) {
      events.push({ topic: options.trigger, data: { id, state: from } });
    }
    const saved = await moving.run(true, () =>
      this._repo().update(
        id,
        { ...changes, [this.field]: to },
        {
          revision: options.revision,
          events,
          ...(unset.length === 0 ? {} : { unset }),
        },
      ),
    );
    return saved as StoredRecord<D>;
  }

  /**
   * Schedules the timeout of `state` for the record. The job of a state the record left is not
   * cancelled: it is skipped when due, as the record moved on; entering the state again replaces it.
   */
  private async _schedule(
    doc: D,
    state: S,
    isolation: Readonly<Record<string, string>> | undefined,
  ): Promise<void> {
    const due = this.machine.findTimeout(state, doc);
    if (due === undefined) {
      return;
    }
    const id = String((doc as Record<string, unknown>)['id']);
    await delayedJobs.schedule(FlowTimeoutJob, {
      delayMs: due.delayMs,
      data: {
        machine: this.machine.name,
        id,
        state,
        ...(isolation === undefined ? {} : { isolation }),
        records: [
          recordTies.of(this.entity, id, {
            field: this.field,
            values: [state],
            ...(isolation === undefined ? {} : { isolation }),
          }),
        ],
      },
      // One job per record and state: a new state's job never replaces the current state's, so a
      // move whose write fails keeps the timeout it had (the new job is skipped as moved on).
      // The isolation is part of the key: two tenants may hold a record with the same id.
      key: `flow-timeout:${this.machine.name}:${id}:${state}${this._keyOf(isolation)}`,
      onExists: 'replace',
    });
  }

  /** The isolation values in a job key, `@tenant=velo,region=eu`; empty for a global entity. */
  private _keyOf(isolation: Readonly<Record<string, string>> | undefined): string {
    if (isolation === undefined) {
      return '';
    }
    // Escaped, so a value holding `,`, `=` or `@` never makes two keys equal; sorted by code unit.
    const parts = Object.entries(isolation)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
    return `@${parts.join(',')}`;
  }

  /** The top-level fields the machine changed or removed; `_` fields are the store's. */
  private _diff(
    current: EntityDocument,
    next: EntityDocument,
  ): { changes: EntityDocument; unset: string[] } {
    const changes: EntityDocument = {};
    for (const [key, value] of Object.entries(next)) {
      if (!key.startsWith('_') && JSON.stringify(value) !== JSON.stringify(current[key])) {
        changes[key] = value;
      }
    }
    const unset = Object.keys(current).filter((key) => !key.startsWith('_') && !(key in next));
    return { changes, unset };
  }

  private _read(id: string): Promise<EntityDocument> {
    return this._repo().get(id);
  }

  private _repo(): Repo {
    return repositories.of(this.entity);
  }

  private _stateOf(doc: EntityDocument): S {
    return doc[this.field] as S;
  }

  private _revisionOf(doc: EntityDocument): number {
    return doc['_revision'] as number;
  }
}

class EntityMachinesImpl implements EntityMachines {
  private readonly _bound = new Map<string, EntityMachineImpl<string, object, string>>();

  bind<
    S extends string,
    D extends object,
    G extends string,
    A extends string,
    H extends string,
    V extends string,
  >(machine: StateMachine<S, D, G, A, H, V>, options: BindOptions<D>): EntityMachine<S, D, V> {
    if (this._bound.has(machine.name)) {
      throw new DeveloperError(
        'leyyo.flow.entity.duplicate',
        `The machine ${machine.name} is bound already`,
        {
          machine: machine.name,
          hint: 'A timeout job finds its machine by name, so a name is bound once per process.',
          fix: 'Bind each machine once, where the application sets up its entities.',
        },
      );
    }
    const declared = stateMachines.findByField(options.entity, options.field);
    if (declared !== undefined && declared.name !== machine.name) {
      throw new DeveloperError(
        'leyyo.flow.entity.other-machine',
        `The field ${options.field} holds the states of ${declared.name}, not of ${machine.name}`,
        {
          machine: machine.name,
          declared: declared.name,
          field: options.field,
          hint: 'The rule @IsState of the field names the machine the API documents show for it.',
          fix: `Bind ${declared.name} to the field, or name ${machine.name} in its @IsState.`,
        },
      );
    }
    const topic = options.topic ?? this._topicOf(machine.name);
    if (!TOPIC.test(topic)) {
      throw new DeveloperError(
        'leyyo.flow.entity.invalid-topic',
        `${topic} cannot be the topic of the machine ${machine.name}`,
        {
          machine: machine.name,
          topic,
          hint: 'A topic is dotted lowercase kebab-case in two parts at least and never starts with leyyo.',
          fix: "Give the topic: entityMachines.bind(machine, { entity, field, topic: 'velo.rental.bike-moved' }).",
        },
      );
    }
    const bound = new EntityMachineImpl(machine, options.entity, options.field, topic);
    this._bound.set(machine.name, bound as unknown as EntityMachineImpl<string, object, string>);
    return bound;
  }

  $testReset(): void {
    this._bound.clear();
  }

  /** Fires a timeout for the job; a machine this process does not know fails the try. */
  async fire(data: TimeoutData): Promise<void> {
    const bound = this._bound.get(data.machine);
    if (bound === undefined) {
      throw new DeveloperError(
        'leyyo.flow.entity.unknown-machine',
        `No machine ${data.machine} is bound in this process`,
        {
          machine: data.machine,
          hint: 'A timeout runs on the pod that picks its job, which binds the machine too.',
          fix: 'Bind the machine with entityMachines.bind in every process that runs delayed jobs.',
        },
      );
    }
    // An isolated record is read and written in its own isolation: no call carries it to a job.
    await (data.isolation === undefined
      ? bound.fire(data.id, data.state)
      : entityContext.runIn(data.isolation, () => bound.fire(data.id, data.state)));
  }

  /** `velo.rental.BikeState` gives `velo.rental.bike-state.moved`. */
  private _topicOf(name: string): string {
    const kebab = name
      .split('.')
      .map((part) => part.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase())
      .join('.');
    return `${kebab}.moved`;
  }
}

const entityMachinesImpl = new EntityMachinesImpl();

/** Binds state machines to entities: `entityMachines.bind(bikeMachine, { entity, field })`. */
export const entityMachines: EntityMachines = entityMachinesImpl;

/** The delayed job of a timeout; skipped by `@leyyo/delayed-entity` when the record moved on. */
@DelayedJob({ description: 'the timeout of a state of a flow-fsm machine' })
@Fqn(FQN)
class FlowTimeoutJob extends EntityDelayedJob<TimeoutData> {
  override run(ctx: DelayedJobContext<TimeoutData>): Promise<void> {
    return entityMachinesImpl.fire(ctx.data);
  }
}
