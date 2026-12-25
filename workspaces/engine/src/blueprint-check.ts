import { DeveloperError } from '@leyyo/core';
import type { BlueprintJson, NodeJson } from '@leyyo/flow-types';
import type { BlueprintStore } from './run-types.ts';
import { flowConnectors } from './flow-connectors.ts';
import { PortKindItems } from './port-kind.ts';

const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Checks blueprints before they run. */
class BlueprintCheck {
  /**
   * The start nodes of a valid blueprint: the nodes no edge enters.
   * @throws {DeveloperError} `leyyo.flow.engine.invalid-blueprint`.
   */
  check(blueprint: BlueprintJson): string[] {
    const flow = `${blueprint.fqn}@${String(blueprint.version)}`;
    const ports = new Map<string, readonly string[]>();
    for (const node of blueprint.nodes) {
      if (ports.has(node.id)) {
        this._fail(flow, `the node id ${node.id} is given twice`);
      }
      const connector = flowConnectors.find(node.connector);
      if (connector === undefined) {
        this._fail(flow, `the node ${node.id} names ${node.connector}, which is not attached`);
      }
      const literal = (connector.literalInputs ?? []).find(
        (key) => typeof node.inputs[key] === 'string' && node.inputs[key].includes('{{'),
      );
      if (literal !== undefined) {
        this._fail(
          flow,
          `the node ${node.id} has a reference in ${literal}, which is never filled`,
        );
      }
      const inputProblem = connector.check?.(node.inputs, node);
      if (inputProblem !== undefined) {
        this._fail(flow, `the node ${node.id} ${inputProblem}`);
      }
      const described = flowConnectors
        .describe()
        .find((d) => `${d.fqn}@${String(d.version)}` === node.connector);
      const own = described?.ports.map((p) => p.name) ?? [];
      ports.set(node.id, [
        ...own,
        ...this._nodePorts(flow, node, own, described?.dynamicPorts === true),
      ]);
    }
    const entered = this._checkEdges(flow, blueprint, ports);
    const starts = blueprint.nodes.filter((n) => !entered.has(n.id)).map((n) => n.id);
    if (starts.length === 0) {
      this._fail(flow, 'no node is free of entering edges, so nothing starts');
    }
    return starts;
  }

  /** The nodes an edge enters; every edge between known nodes and ports, no edge into a trigger. */
  private _checkEdges(
    flow: string,
    blueprint: BlueprintJson,
    ports: ReadonlyMap<string, readonly string[]>,
  ): Set<string> {
    const entered = new Set<string>();
    for (const edge of blueprint.edges) {
      if (!ports.get(edge.source)?.includes(edge.sourcePort)) {
        this._fail(
          flow,
          `the edge ${edge.id} leaves ${edge.source} by ${edge.sourcePort}, which is not a port of a node`,
        );
      }
      if (!ports.has(edge.target)) {
        this._fail(flow, `the edge ${edge.id} enters ${edge.target}, which is not a node`);
      }
      entered.add(edge.target);
    }
    for (const node of blueprint.nodes) {
      if (entered.has(node.id) && flowConnectors.find(node.connector)?.kind === 'trigger') {
        this._fail(flow, `the trigger ${node.id} has an edge entering it`);
      }
    }
    return entered;
  }

  /** The node's own ports, checked: only for a connector with `dynamicPorts`, new kebab-case names. */
  private _nodePorts(
    flow: string,
    node: NodeJson,
    own: readonly string[],
    isDynamic: boolean,
  ): string[] {
    const names: string[] = [];
    for (const port of node.ports ?? []) {
      if (!isDynamic) {
        this._fail(flow, `the node ${node.id} gives ports, which its connector does not take`);
      }
      const isNew = KEBAB.test(port.name) && !own.includes(port.name) && !names.includes(port.name);
      if (!isNew || !(PortKindItems as readonly string[]).includes(port.kind)) {
        this._fail(
          flow,
          `the port ${port.name} of ${node.id} is not a new kebab-case name of a known kind`,
        );
      }
      names.push(port.name);
    }
    return names;
  }

  /**
   * Every own port of a node whose connector asks for it (`isEveryPortConnected`) has an edge.
   * @throws {DeveloperError} `leyyo.flow.engine.unconnected-port`.
   */
  checkConnected(blueprint: BlueprintJson): void {
    const flow = `${blueprint.fqn}@${String(blueprint.version)}`;
    for (const node of blueprint.nodes) {
      if (flowConnectors.find(node.connector)?.isEveryPortConnected !== true) {
        continue;
      }
      const free = (node.ports ?? []).find(
        (p) => !blueprint.edges.some((e) => e.source === node.id && e.sourcePort === p.name),
      );
      if (free !== undefined) {
        throw new DeveloperError(
          'leyyo.flow.engine.unconnected-port',
          `The flow ${flow} leaves the port ${free.name} of ${node.id} free`,
          {
            flow,
            node: node.id,
            port: free.name,
            fix: 'Lead the port to the node that handles it, or remove the button.',
          },
        );
      }
    }
  }

  /**
   * Keeps a version in the store; one kept already must be the same, since a version never
   * changes and runs read it again after a wait. Answers the reference of the copy a run is pinned
   * to when the store may still change the version (a draft).
   * @throws {DeveloperError} `leyyo.flow.engine.changed-version`.
   */
  async keep(store: BlueprintStore, blueprint: BlueprintJson): Promise<string | undefined> {
    await store.save(blueprint);
    const ref = `${blueprint.fqn}@${String(blueprint.version)}`;
    const kept = await store.find(ref);
    if (kept !== undefined && this._canonical(kept) !== this._canonical(blueprint)) {
      throw new DeveloperError(
        'leyyo.flow.engine.changed-version',
        `The flow ${ref} is kept with other contents; a change is a new version`,
        { flow: ref },
      );
    }
    return store.pin?.(blueprint);
  }

  /** JSON with the keys of every object in order, so two equal blueprints compare equal. */
  private _canonical(value: unknown): string {
    return JSON.stringify(value, (_key, v: unknown) =>
      typeof v === 'object' && v !== null && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
        : v,
    );
  }

  private _fail(flow: string, problem: string): never {
    throw new DeveloperError(
      'leyyo.flow.engine.invalid-blueprint',
      `The flow ${flow} is not valid: ${problem}`,
      {
        flow,
        problem,
        hint: 'A blueprint names attached connectors and their ports, and starts somewhere.',
        fix: 'Attach the missing connector, or correct the node or the edge of the blueprint.',
      },
    );
  }
}

/** The one checker of the package; never exported from it. */
export const blueprintCheck = new BlueprintCheck();
