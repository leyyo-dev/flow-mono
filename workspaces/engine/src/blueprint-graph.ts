import type { BlueprintJson } from '@leyyo/flow-types';
import type { FlowRun, QueueEntry } from './run-types.ts';
import type { EnteringEdge } from './types.ts';

/** Reads the edges of a blueprint for the runner. */
class BlueprintGraph {
  /** The nodes whose edges come back to a node, by blueprint and node: a blueprint never changes. */
  private readonly _bodies = new WeakMap<BlueprintJson, Map<string, ReadonlySet<string>>>();

  /**
   * The run without the queued and waiting nodes that lead to `nodeId` and that it does not lead
   * back to: the late branches of a round, stopped. What those nodes kept goes too: no step
   * reaches them any more.
   */
  withoutUpstream(run: FlowRun, blueprint: BlueprintJson, nodeId: string): FlowRun {
    const downstream = this._reach(blueprint, nodeId, 'down');
    const upstream = this._reach(blueprint, nodeId, 'up');
    const isLate = (node: string): boolean => upstream.has(node) && !downstream.has(node);
    return {
      ...run,
      queue: run.queue.filter((e) => !isLate(e.node)),
      waits: run.waits.filter((w) => !isLate(w.node)),
      states: Object.fromEntries(Object.entries(run.states).filter(([node]) => !isLate(node))),
    };
  }

  /** The edges that enter `nodeId`, each with whether a queued or waiting node may lead to it. */
  entering(
    blueprint: BlueprintJson,
    nodeId: string,
    run: Pick<FlowRun, 'queue' | 'waits'>,
  ): EnteringEdge[] {
    const edges = blueprint.edges
      .map((e, edge) => ({ edge, from: e.source, target: e.target }))
      .filter((e) => e.target === nodeId);
    // One edge is never late for another, so the walk is only for the nodes where branches meet.
    const isJoined = edges.length > 1;
    const live = isJoined ? this._live(blueprint, nodeId, run) : new Set<string>();
    const body = isJoined ? this._bodyOf(blueprint, nodeId) : live;
    return edges.map(({ edge, from }) => ({
      edge,
      from,
      isComing: live.has(from) || run.queue.some((q) => q.node === nodeId && q.edge === edge),
      isBack: body.has(from),
    }));
  }

  /**
   * What a node leads to before the flow passes, once more, a node that every way to it passes (an
   * outer loop): the body of a loop. An edge from it comes back to the node; any other one enters it
   * anew.
   */
  private _bodyOf(blueprint: BlueprintJson, nodeId: string): ReadonlySet<string> {
    let bodies = this._bodies.get(blueprint);
    if (bodies === undefined) {
      bodies = new Map();
      this._bodies.set(blueprint, bodies);
    }
    const key = `${String(blueprint.version)}:${String(blueprint.edges.length)}:${nodeId}`;
    let body = bodies.get(key);
    if (body === undefined) {
      const entered = new Set(blueprint.edges.map((e) => e.target));
      const starts = blueprint.nodes.map((n) => n.id).filter((id) => !entered.has(id));
      const gates = blueprint.nodes
        .map((n) => n.id)
        .filter((id) => id !== nodeId && !this._walk(blueprint, starts, new Set([id])).has(nodeId));
      const first = blueprint.edges.filter((e) => e.source === nodeId).map((e) => e.target);
      body = this._walk(blueprint, first, new Set([nodeId, ...gates]));
      bodies.set(key, body);
    }
    return body;
  }

  /** The nodes reached from `starts`, these too, without the closed ones. */
  private _walk(
    blueprint: BlueprintJson,
    starts: readonly string[],
    closed: ReadonlySet<string>,
  ): Set<string> {
    const found = new Set<string>();
    const next = [...starts];
    for (let node = next.pop(); node !== undefined; node = next.pop()) {
      if (!closed.has(node) && !found.has(node)) {
        found.add(node);
        next.push(...blueprint.edges.filter((e) => e.source === node).map((e) => e.target));
      }
    }
    return found;
  }

  /** The queued and waiting nodes and what they lead to without going through `nodeId`. */
  private _live(
    blueprint: BlueprintJson,
    nodeId: string,
    run: Pick<FlowRun, 'queue' | 'waits'>,
  ): Set<string> {
    const starts = [...run.queue, ...run.waits].map((e) => e.node);
    return this._walk(blueprint, starts, new Set([nodeId]));
  }

  /** The nodes reachable from `start` along the edges (`down`) or against them (`up`). */
  private _reach(blueprint: BlueprintJson, start: string, way: 'up' | 'down'): Set<string> {
    const found = new Set<string>();
    const next = [start];
    for (let node = next.pop(); node !== undefined; node = next.pop()) {
      for (const e of blueprint.edges) {
        const [from, to] = way === 'down' ? [e.source, e.target] : [e.target, e.source];
        if (from === node && !found.has(to)) {
          found.add(to);
          next.push(to);
        }
      }
    }
    return found;
  }

  /**
   * The nodes the edges of a node's port enter, each with the node and the edge they came by and
   * the rounds of the branch.
   */
  targets(
    blueprint: BlueprintJson,
    nodeId: string,
    port: string,
    rounds?: Readonly<Record<string, number>>,
  ): QueueEntry[] {
    const kept = rounds === undefined ? {} : { rounds };
    return blueprint.edges.flatMap((e, edge) =>
      e.source === nodeId && e.sourcePort === port
        ? [{ node: e.target, from: nodeId, edge, ...kept }]
        : [],
    );
  }
}

/** The one graph reader of the package; never exported from it. */
export const blueprintGraph = new BlueprintGraph();
