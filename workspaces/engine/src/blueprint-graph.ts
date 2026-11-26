import type { BlueprintJson } from '@leyyo/flow-types';
import type { FlowRun, QueueEntry } from './run-types.ts';

/** Reads the edges of a blueprint for the runner. */
class BlueprintGraph {
  /**
   * The run without the queued and waiting nodes that lead to `nodeId` and that it does not lead
   * back to: the late branches of a round, stopped.
   */
  withoutUpstream(run: FlowRun, blueprint: BlueprintJson, nodeId: string): FlowRun {
    const downstream = this._reach(blueprint, nodeId, 'down');
    const upstream = this._reach(blueprint, nodeId, 'up');
    const isLate = (node: string): boolean => upstream.has(node) && !downstream.has(node);
    return {
      ...run,
      queue: run.queue.filter((e) => !isLate(e.node)),
      waits: run.waits.filter((w) => !isLate(w.node)),
    };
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

  /** The nodes the edges of a node's port enter, each with the node they came from. */
  targets(blueprint: BlueprintJson, nodeId: string, port: string): QueueEntry[] {
    return blueprint.edges
      .filter((e) => e.source === nodeId && e.sourcePort === port)
      .map((e) => ({ node: e.target, from: nodeId }));
  }
}

/** The one graph reader of the package; never exported from it. */
export const blueprintGraph = new BlueprintGraph();
