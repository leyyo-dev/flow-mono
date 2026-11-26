import { RecordNotFoundError } from '@leyyo/entity';
import { flowEngine, type SimulateOptions } from '@leyyo/flow-engine';
import { stateMachines } from '@leyyo/flow-fsm';
import type { BlueprintJson } from '@leyyo/flow-types';
import { BlueprintStatusItems, type BlueprintStatus } from './blueprint-status.ts';
import { blueprintRepo, type EntityFlowStorage } from './entity-run-store.ts';
import { BlueprintPublishedError } from './errors/blueprint-published.error.ts';
import { FQN } from './namespace.ts';

/** A version of a flow and where it is in its life. */
export interface KeptBlueprint {
  readonly status: BlueprintStatus;
  readonly blueprint: BlueprintJson;
  /** The samples of its simulations, when saved (`saveSamples`). */
  readonly samples?: NonNullable<SimulateOptions['samples']>;
}

/** The life of the versions of flows on entities: drafts, published and archived versions. */
export interface FlowBlueprints {
  /** Where the blueprints are kept; the defaults of `entityBlueprintStore` when not called. */
  configure(storage: EntityFlowStorage): void;
  /**
   * Saves a version as a draft, which may change until it is published.
   * @throws {BlueprintPublishedError} for a version that is published or archived.
   */
  saveDraft(blueprint: BlueprintJson): Promise<void>;
  /**
   * Publishes a draft (or an archived version again): checks it and the flows it calls, makes it immutable and lets its
   * triggers listen (`flowEngine.activate`).
   * @throws {RecordNotFoundError}; {DeveloperError} `leyyo.flow.engine.invalid-blueprint`,
   * `unknown-flow` or `call-cycle` (the flows it calls must be kept, none calling back),
   * `unconnected-port` (a button of a task that leads nowhere);
   * {TransitionNotAllowedError} of `@leyyo/flow-fsm` for a version that is published already.
   */
  publish(ref: string): Promise<void>;
  /**
   * Archives a published version: its triggers stop, its running runs go on.
   * @throws {RecordNotFoundError}; {TransitionNotAllowedError} for a version that is not published.
   */
  archive(ref: string): Promise<void>;
  /**
   * Keeps the samples of a version's simulations with it, whatever its status: they are test data
   * of the flow, not part of it (`flowEngine.simulate(blueprint, { samples })`).
   * @throws {RecordNotFoundError} for a version that is not kept.
   */
  saveSamples(ref: string, samples: NonNullable<SimulateOptions['samples']>): Promise<void>;
  /** A version and its status, or `undefined`. */
  find(ref: string): Promise<KeptBlueprint | undefined>;
}

/** The moves of a version's life; the machine dogfoods `@leyyo/flow-fsm`. */
const lifeMachine = stateMachines.define<BlueprintStatus, { status: BlueprintStatus }>()({
  name: FQN.of('BlueprintLife'),
  states: BlueprintStatusItems,
  initial: 'draft',
  transitions: {
    draft: { published: true },
    published: { archived: true },
    archived: { published: true },
  },
});

class FlowBlueprintsImpl implements FlowBlueprints {
  private _storage: EntityFlowStorage = {};

  configure(storage: EntityFlowStorage): void {
    this._storage = storage;
  }

  async saveDraft(blueprint: BlueprintJson): Promise<void> {
    const id = `${blueprint.fqn}@${String(blueprint.version)}`;
    const found = await this._repo().find(id);
    if (found === undefined) {
      await this._repo().insert({ id, status: 'draft', blueprint });
      return;
    }
    if (found['status'] !== 'draft') {
      throw new BlueprintPublishedError({ flow: id, status: found['status'] });
    }
    await this._repo().update(id, { blueprint }, { revision: found['_revision'] as number });
  }

  async publish(ref: string): Promise<void> {
    const found = await this._get(ref);
    const blueprint = found['blueprint'] as BlueprintJson;
    await flowEngine.checkPublishing(blueprint);
    await this._move(found, 'published');
    await flowEngine.activate(blueprint);
  }

  async archive(ref: string): Promise<void> {
    await this._move(await this._get(ref), 'archived');
    await flowEngine.deactivate(ref);
  }

  async saveSamples(ref: string, samples: NonNullable<SimulateOptions['samples']>): Promise<void> {
    const found = await this._get(ref);
    await this._repo().update(
      ref,
      { samples: JSON.parse(JSON.stringify(samples)) as unknown },
      { revision: found['_revision'] as number },
    );
  }

  async find(ref: string): Promise<KeptBlueprint | undefined> {
    const found = await this._repo().find(ref);
    return found === undefined
      ? undefined
      : {
          status: found['status'] as BlueprintStatus,
          blueprint: found['blueprint'] as BlueprintJson,
          ...(found['samples'] === undefined
            ? {}
            : { samples: found['samples'] as NonNullable<SimulateOptions['samples']> }),
        };
  }

  /** Moves a version with the machine and writes it with the revision it was read at. */
  private async _move(found: Record<string, unknown>, to: BlueprintStatus): Promise<void> {
    const from = found['status'] as BlueprintStatus;
    await lifeMachine.transition({ from, to, doc: { status: from } });
    await this._repo().update(
      found['id'] as string,
      { status: to },
      { revision: found['_revision'] as number },
    );
  }

  private async _get(ref: string): Promise<Record<string, unknown>> {
    const found = await this._repo().find(ref);
    if (found === undefined) {
      throw new RecordNotFoundError({ entity: FQN.of('FlowBlueprintRecord'), id: ref });
    }
    return found;
  }

  private _repo(): ReturnType<typeof blueprintRepo> {
    return blueprintRepo(this._storage);
  }
}

/** The life of the versions of flows: `flowBlueprints.saveDraft(blueprint)`, `publish`, `archive`. */
export const flowBlueprints: FlowBlueprints = new FlowBlueprintsImpl();
