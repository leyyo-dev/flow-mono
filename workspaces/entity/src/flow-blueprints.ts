import { DeveloperError } from '@leyyo/core';
import { RecordNotFoundError } from '@leyyo/entity';
import { flowEngine, flowExports, type SimulateOptions } from '@leyyo/flow-engine';
import { stateMachines } from '@leyyo/flow-fsm';
import type { BlueprintJson, FlowManifestJson } from '@leyyo/flow-types';
import { BlueprintStatusItems, type BlueprintStatus } from './blueprint-status.ts';
import { blueprintRepo, mainBlueprintStorage } from './entity-blueprint-store.ts';
import { BlueprintPublishedError } from './errors/blueprint-published.error.ts';
import { FQN } from './leyyo/namespace.ts';
import { publishedTriggers } from './published-triggers.ts';

/** A version of a flow and where it is in its life. */
export interface KeptBlueprint {
  readonly status: BlueprintStatus;
  readonly blueprint: BlueprintJson;
  /** The samples of its simulations, when saved (`saveSamples`). */
  readonly samples?: NonNullable<SimulateOptions['samples']>;
}

/**
 * The life of the versions of flows on entities: drafts, published and archived versions, kept
 * where the blueprint store `main` keeps them (`FlowBlueprintEntity.create().configure({ store,
 * blueprints }).attach()`), else in `leyyo_flow_blueprints` of the record store `main`.
 */
export interface FlowBlueprints {
  /**
   * Saves a version as a draft, which may change until it is published.
   * @throws {BlueprintPublishedError} for a version that is published or archived.
   */
  saveDraft(blueprint: BlueprintJson): Promise<void>;
  /**
   * Publishes a draft (or an archived version again): checks it and the flows it calls, makes it immutable and lets its
   * triggers listen: here at once (`flowEngine.activate`), in every other pod, and in one that
   * starts later, at its next recovery round (`FlowSettings.intervalMs`).
   * @throws {RecordNotFoundError}; {DeveloperError} `leyyo.flow.engine.invalid-blueprint`,
   * `unknown-flow` or `call-cycle` (the flows it calls must be kept, none calling back),
   * `unconnected-port` (a button of a task that leads nowhere);
   * {TransitionNotAllowedError} of `@leyyo/flow-fsm` for a version that is published already.
   */
  publish(ref: string): Promise<void>;
  /**
   * Archives a published version: its triggers stop (in the other pods at their next recovery
   * round), its running runs go on.
   * @throws {RecordNotFoundError}; {TransitionNotAllowedError} for a version that is not published.
   */
  archive(ref: string): Promise<void>;
  /**
   * Keeps the samples of a version's simulations with it, whatever its status: they are test data
   * of the flow, not part of it (`flowEngine.simulate(blueprint, { samples })`).
   * @throws {RecordNotFoundError} for a version that is not kept.
   */
  saveSamples(ref: string, samples: NonNullable<SimulateOptions['samples']>): Promise<void>;
  /**
   * The manifest of versions (`flowExports.manifest`): them, the flows they call, their
   * connectors, and with `withSamples` the samples kept with each.
   * @throws {RecordNotFoundError} for a version that is not kept.
   */
  export(
    refs: readonly string[],
    options?: { readonly withSamples?: boolean },
  ): Promise<FlowManifestJson>;
  /**
   * Imports the flows of a manifest as drafts (a person publishes them) with their samples; a
   * version kept here already is left as it is. Answers the refs.
   * @throws {DeveloperError} `leyyo.flow.engine.import-refused` with the `problems` of the
   * preflight; {BlueprintPublishedError} for a version published here with other contents.
   */
  import(manifest: FlowManifestJson): Promise<string[]>;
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
  async saveDraft(blueprint: BlueprintJson): Promise<void> {
    const id = `${blueprint.fqn}@${String(blueprint.version)}`;
    const found = await this._repo().find(id);
    if (found === undefined) {
      await this._repo().insert({
        id,
        status: 'draft',
        fqn: blueprint.fqn,
        version: blueprint.version,
        blueprint,
      });
      return;
    }
    if (found['status'] !== 'draft') {
      throw new BlueprintPublishedError({ flow: id, status: found['status'] });
    }
    await this._repo().update(
      id,
      { blueprint },
      found._revision === undefined ? {} : { revision: found._revision },
    );
  }

  async publish(ref: string): Promise<void> {
    const found = await this._get(ref);
    const blueprint = found['blueprint'] as BlueprintJson;
    await flowEngine.checkPublishing(blueprint);
    await this._move(found, 'published', { listens: publishedTriggers.hasTrigger(blueprint) });
    await publishedTriggers.activate(blueprint);
  }

  async archive(ref: string): Promise<void> {
    await this._move(await this._get(ref), 'archived');
    await publishedTriggers.deactivate(ref);
  }

  async saveSamples(ref: string, samples: NonNullable<SimulateOptions['samples']>): Promise<void> {
    const found = await this._get(ref);
    await this._repo().update(
      ref,
      { samples: JSON.parse(JSON.stringify(samples)) as unknown },
      { revision: found['_revision'] as number },
    );
  }

  async export(
    refs: readonly string[],
    options: { readonly withSamples?: boolean } = {},
  ): Promise<FlowManifestJson> {
    const blueprints: BlueprintJson[] = [];
    for (const ref of refs) {
      blueprints.push((await this._get(ref))['blueprint'] as BlueprintJson);
    }
    const manifest = await flowExports.manifest(blueprints);
    if (options.withSamples !== true) {
      return manifest;
    }
    const samples: Record<string, unknown> = {};
    for (const blueprint of manifest.flows) {
      const ref = `${blueprint.fqn}@${String(blueprint.version)}`;
      const kept = await this.find(ref);
      if (kept?.samples !== undefined) {
        samples[ref] = kept.samples;
      }
    }
    return { ...manifest, samples };
  }

  async import(manifest: FlowManifestJson): Promise<string[]> {
    const problems = await flowExports.preflight(manifest);
    if (problems.length > 0) {
      throw new DeveloperError(
        'leyyo.flow.engine.import-refused',
        `The flows cannot be imported: ${problems.join('; ')}`,
        { problems },
      );
    }
    const refs: string[] = [];
    for (const blueprint of manifest.flows) {
      const ref = `${blueprint.fqn}@${String(blueprint.version)}`;
      refs.push(ref);
      // A version kept here is left as it is, its samples too.
      if ((await this.find(ref)) !== undefined) {
        continue;
      }
      await this.saveDraft(blueprint);
      const samples = manifest.samples?.[ref];
      if (samples !== undefined) {
        await this.saveSamples(ref, samples as NonNullable<SimulateOptions['samples']>);
      }
    }
    return refs;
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
  private async _move(
    found: Record<string, unknown>,
    to: BlueprintStatus,
    changes: { readonly listens?: boolean } = {},
  ): Promise<void> {
    const from = found['status'] as BlueprintStatus;
    await lifeMachine.transition({ from, to, doc: { status: from } });
    await this._repo().update(
      found['id'] as string,
      { ...changes, status: to },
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
    return blueprintRepo(mainBlueprintStorage());
  }
}

/** The life of the versions of flows: `flowBlueprints.saveDraft(blueprint)`, `publish`, `archive`. */
export const flowBlueprints: FlowBlueprints = new FlowBlueprintsImpl();
