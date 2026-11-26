import type { LocalText, PortJson } from './connector.ts';

/** A node of a blueprint: a connector with its input. */
export interface NodeJson {
  /** Its id in the blueprint (`node-3`), kept for good: edges, samples and runs name it. */
  readonly id: string;
  /** The connector, `fqn@version` (`velo.notify.SendEmail@2`). */
  readonly connector: string;
  readonly label?: LocalText;
  /**
   * The node's own ports, for a connector with `dynamicPorts` (the cases of a switch, the buttons
   * of a task); besides the connector's ports.
   */
  readonly ports?: readonly PortJson[];
  /** The input of the connector; strings may hold references to earlier outputs. */
  readonly inputs: Readonly<Record<string, unknown>>;
  /** Where an editor draws it; leyyo keeps it and reads nothing of it. */
  readonly position?: { readonly x: number; readonly y: number };
}

/** An edge: leaving a node by a port, entering another node. */
export interface EdgeJson {
  readonly id: string;
  readonly source: string;
  readonly sourcePort: string;
  readonly target: string;
}

/** A flow as it is kept, exported and drawn. A published version never changes. */
export interface BlueprintJson {
  /** The FQN of the flow (`velo.orders.ConfirmOrder`). */
  readonly fqn: string;
  readonly version: number;
  readonly label?: LocalText;
  readonly nodes: readonly NodeJson[];
  readonly edges: readonly EdgeJson[];
  /**
   * The last number given per kind of made id (`node` for `node-3`, `edge` for `edge-7`); kept with
   * the blueprint so a number is never given again, also after its node was removed.
   */
  readonly counters?: Readonly<Record<string, number>>;
}

/**
 * Flows moved from one service or environment to another: the flows asked for and every flow they
 * call, the connectors they need, and, when asked, the samples of their simulations.
 */
export interface FlowManifestJson {
  readonly kind: 'leyyo.flow.manifest';
  readonly version: 1;
  /** The flows, the asked ones first, then the ones they call. */
  readonly flows: readonly BlueprintJson[];
  /** The connectors (`fqn@version`) the flows name; the importing side must have them attached. */
  readonly connectors: readonly string[];
  /** The samples of the flows' simulations, by `fqn@version`; only when the export asked for them. */
  readonly samples?: Readonly<Record<string, unknown>>;
}
