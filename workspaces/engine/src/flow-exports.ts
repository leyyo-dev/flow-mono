import { DeveloperError } from '@leyyo/core';
import type { BlueprintJson, FlowManifestJson } from '@leyyo/flow-types';
import { blueprintCheck } from './blueprint-check.ts';
import { engineHost } from './engine-host.ts';
import { flowCalls } from './flow-calls.ts';
import { flowConnectors } from './flow-connectors.ts';

const FLOW_CALL = 'leyyo.flow.engine.FlowCall@1';

/** Moves flows between services or environments: a manifest, its preflight, its import. */
export interface FlowExports {
  /**
   * The manifest of flows: them, every flow they call (a fixed callee, its latest published
   * version for a name without one, from the blueprint store), the connectors they all name, and
   * the samples when given.
   * @throws {DeveloperError} `leyyo.flow.engine.unknown-flow` for a callee that is not kept.
   */
  manifest(
    blueprints: readonly BlueprintJson[],
    options?: { readonly samples?: Readonly<Record<string, unknown>> },
  ): Promise<FlowManifestJson>;
  /**
   * What stops an import here, one line each: a connector not attached, a flow that is not valid,
   * a callee neither in the manifest nor kept, a version kept here with other contents. Empty when
   * the import can go.
   */
  preflight(manifest: FlowManifestJson): Promise<string[]>;
  /**
   * Keeps the flows of a manifest in the blueprint store after its preflight; answers their refs.
   * @throws {DeveloperError} `leyyo.flow.engine.import-refused` with the `problems` of the preflight.
   */
  import(manifest: FlowManifestJson): Promise<string[]>;
}

class FlowExportsImpl implements FlowExports {
  async manifest(
    blueprints: readonly BlueprintJson[],
    options: { readonly samples?: Readonly<Record<string, unknown>> } = {},
  ): Promise<FlowManifestJson> {
    const flows = new Map<string, BlueprintJson>();
    const queue = [...blueprints];
    for (let blueprint = queue.shift(); blueprint !== undefined; blueprint = queue.shift()) {
      const ref = this._refOf(blueprint);
      if (flows.has(ref)) {
        continue;
      }
      flows.set(ref, blueprint);
      for (const callee of this._calleesOf(blueprint)) {
        const found = await flowCalls.resolve(callee);
        if (found === undefined) {
          throw new DeveloperError(
            'leyyo.flow.engine.unknown-flow',
            `The flow ${callee}, which ${ref} calls, is not kept`,
            { flow: callee },
          );
        }
        queue.push(found);
      }
    }
    const all = [...flows.values()];
    const connectors = [...new Set(all.flatMap((b) => b.nodes.map((n) => n.connector)))].sort();
    return {
      kind: 'leyyo.flow.manifest',
      version: 1,
      flows: all,
      connectors,
      ...(options.samples === undefined ? {} : { samples: options.samples }),
    };
  }

  async preflight(manifest: FlowManifestJson): Promise<string[]> {
    // A manifest comes from a file: its head is checked before anything is read of it.
    const head = manifest as { readonly kind?: unknown; readonly version?: unknown };
    if (head.kind !== 'leyyo.flow.manifest' || head.version !== 1) {
      return ['the file is no flow manifest of version 1'];
    }
    const problems: string[] = manifest.connectors
      .filter((ref) => flowConnectors.find(ref) === undefined)
      .map((ref) => `the connector ${ref} is not attached`);
    const refs = new Set(manifest.flows.map((b) => this._refOf(b)));
    const fqns = new Set(manifest.flows.map((b) => b.fqn));
    const store = engineHost.get().blueprints();
    for (const blueprint of manifest.flows) {
      const ref = this._refOf(blueprint);
      // A flow that is not valid is named, and its callees are still looked for.
      let isValid = true;
      try {
        blueprintCheck.check(blueprint);
      } catch (e) {
        isValid = false;
        problems.push(
          `${ref}: ${e instanceof DeveloperError ? String(e.params['problem']) : 'not valid'}`,
        );
      }
      const kept = await store.find(ref);
      if (
        isValid &&
        kept !== undefined &&
        JSON.stringify(this._sorted(kept)) !== JSON.stringify(this._sorted(blueprint))
      ) {
        problems.push(`${ref} is kept here with other contents; a change is a new version`);
      }
      for (const callee of this._calleesOf(blueprint)) {
        const isCarried = callee.includes('@') ? refs.has(callee) : fqns.has(callee);
        if (!isCarried && (await flowCalls.resolve(callee)) === undefined) {
          problems.push(`${ref} calls ${callee}, which is neither in the manifest nor kept here`);
        }
      }
    }
    return problems;
  }

  async import(manifest: FlowManifestJson): Promise<string[]> {
    const problems = await this.preflight(manifest);
    if (problems.length > 0) {
      throw new DeveloperError(
        'leyyo.flow.engine.import-refused',
        `The flows cannot be imported: ${problems.join('; ')}`,
        { problems },
      );
    }
    const store = engineHost.get().blueprints();
    for (const blueprint of manifest.flows) {
      await blueprintCheck.keep(store, blueprint);
    }
    return manifest.flows.map((b) => this._refOf(b));
  }

  /** The fixed callees of a flow's `FlowCall` nodes. */
  private _calleesOf(blueprint: BlueprintJson): string[] {
    return blueprint.nodes.flatMap((n) => {
      const flow = n.inputs['flow'];
      return n.connector === FLOW_CALL && typeof flow === 'string' && !flow.includes('{{')
        ? [flow]
        : [];
    });
  }

  private _refOf(blueprint: BlueprintJson): string {
    return `${blueprint.fqn}@${String(blueprint.version)}`;
  }

  /** A copy with the keys of every object in order, to compare two blueprints. */
  private _sorted(value: unknown): unknown {
    return JSON.parse(
      JSON.stringify(value, (_key, v: unknown) =>
        typeof v === 'object' && v !== null && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
          : v,
      ),
    ) as unknown;
  }
}

/** Moves flows: `flowExports.manifest([order])`, `preflight(manifest)`, `import(manifest)`. */
export const flowExports: FlowExports = new FlowExportsImpl();
