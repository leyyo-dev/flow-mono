import type { BlueprintJson, EdgeJson, NodeJson } from '@leyyo/flow-types';

/** Makes the ids of nodes and edges that a person did not name. */
export interface BlueprintIds {
  /**
   * The next id of a kind (`node-4`), and the blueprint with its counter moved on; a number is
   * never given again, also after its node was removed, and an id taken by hand is skipped.
   */
  next(blueprint: BlueprintJson, kind: 'node' | 'edge'): { id: string; blueprint: BlueprintJson };
  /** Adds a node without an id (`node-N`) or with its own. */
  addNode(blueprint: BlueprintJson, node: Omit<NodeJson, 'id'> & { id?: string }): BlueprintJson;
  /** Adds an edge without an id (`edge-N`) or with its own. */
  addEdge(blueprint: BlueprintJson, edge: Omit<EdgeJson, 'id'> & { id?: string }): BlueprintJson;
}

class BlueprintIdsImpl implements BlueprintIds {
  next(blueprint: BlueprintJson, kind: 'node' | 'edge'): { id: string; blueprint: BlueprintJson } {
    const taken = new Set(
      kind === 'node' ? blueprint.nodes.map((n) => n.id) : blueprint.edges.map((e) => e.id),
    );
    let counter = blueprint.counters?.[kind] ?? 0;
    let id: string;
    do {
      counter++;
      id = `${kind}-${String(counter)}`;
    } while (taken.has(id));
    return {
      id,
      blueprint: { ...blueprint, counters: { ...blueprint.counters, [kind]: counter } },
    };
  }

  addNode(blueprint: BlueprintJson, node: Omit<NodeJson, 'id'> & { id?: string }): BlueprintJson {
    if (node.id !== undefined) {
      return { ...blueprint, nodes: [...blueprint.nodes, { ...node, id: node.id }] };
    }
    const made = this.next(blueprint, 'node');
    return { ...made.blueprint, nodes: [...blueprint.nodes, { ...node, id: made.id }] };
  }

  addEdge(blueprint: BlueprintJson, edge: Omit<EdgeJson, 'id'> & { id?: string }): BlueprintJson {
    if (edge.id !== undefined) {
      return { ...blueprint, edges: [...blueprint.edges, { ...edge, id: edge.id }] };
    }
    const made = this.next(blueprint, 'edge');
    return { ...made.blueprint, edges: [...blueprint.edges, { ...edge, id: made.id }] };
  }
}

/** Makes ids for blueprints: `blueprintIds.addNode(blueprint, { connector, inputs })`. */
export const blueprintIds: BlueprintIds = new BlueprintIdsImpl();
