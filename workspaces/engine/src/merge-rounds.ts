import type { BlueprintJson } from '@leyyo/flow-types';
import { blueprintGraph } from './blueprint-graph.ts';
import { MergeIncompleteError } from './errors/merge-incomplete.error.ts';
import { FQN } from './leyyo/namespace.ts';
import { runProblems } from './run-problems.ts';
import type { FlowRun, RunError } from './run-types.ts';
import type { ConnectorResult, EnteringEdge, NodeContext } from './types.ts';

const MERGE = `${FQN.of('Merge')}@1`;

/** How many rounds of each `any` lie behind a branch, by node id. */
type Rounds = Readonly<Record<string, number>>;

/** What a merge keeps between its visits. */
interface MergeState {
  /** `all`: the nodes the arrivals not used yet came from. */
  readonly arrived: readonly string[];
  /** `all`: the edge of each arrival; missing in a run an earlier version wrote. */
  readonly edges?: readonly number[];
  /** `any`: whether later arrivals of a round gone on are still to come. */
  readonly isDone: boolean;
  /** `any` of a run of an earlier version: the edges of those later arrivals. */
  readonly late?: readonly number[];
  /** `any`: the round that begins with the next arrival of a branch that has it still before it. */
  readonly round?: number;
  /** `all`: the rounds of the branch of each arrival. */
  readonly rounds?: readonly Rounds[];
}

/** An arrival at a merge: the node it came from and the edge. */
interface Arrival {
  readonly from: string;
  readonly edge: number;
  readonly rounds: Rounds;
}

/**
 * The rounds of a `Merge`. Arrivals are counted per entering edge, never by their number: a branch
 * that comes twice never stands in for one that did not come.
 */
class MergeRounds {
  /**
   * `all`: goes on once an arrival of every entering edge is there and uses one of each; the
   * others stay for the next round.
   */
  all(node: NodeContext, entering: readonly EnteringEdge[]): ConnectorResult<unknown> {
    const held = this._held(node.state as MergeState | null, entering);
    const arrivals = [...held, this._arrivalOf(node, entering, held)];
    const used = entering.map((e) => arrivals.findIndex((a) => a.edge === e.edge));
    if (used.includes(-1)) {
      return { isHeld: true, state: this._stateOf(arrivals) };
    }
    const isUsed = (index: number): boolean => entering.length === 0 || used.includes(index);
    const joined = arrivals.filter((_, index) => isUsed(index));
    return {
      output: { arrived: joined.map((a) => a.from) },
      state: this._stateOf(arrivals.filter((_, index) => !isUsed(index))),
      rounds: this._joined(joined.map((a) => a.rounds)),
    };
  }

  /**
   * `any`: goes on with the first arrival of a round and holds the later ones. Every branch carries
   * how many rounds of the merge lie behind it: one that has the round gone on still before it came
   * late, however far the run has gone meanwhile; one that comes back in a loop begins the next.
   */
  any(node: NodeContext, entering: readonly EnteringEdge[]): ConnectorResult<unknown> {
    const state = node.state as MergeState | null;
    if (state !== null && state.round === undefined) {
      return this._anyByEdge(node, entering);
    }
    const passed = node.rounds?.[node.id] ?? 0;
    if (passed < (state?.round ?? 0)) {
      return { isHeld: true, state };
    }
    const round = passed + 1;
    return {
      output: { from: node.from ?? null },
      state: { arrived: [], isDone: true, round } satisfies MergeState,
      rounds: { ...node.rounds, [node.id]: round },
      cancelUpstream: true,
    };
  }

  /**
   * `any` of a run an earlier version began: the late arrivals are those of the edges a branch was
   * still on its way to. An edge nothing was on its way to (a branch an `If` did not choose) owes
   * no arrival, so its next one begins a round.
   */
  private _anyByEdge(
    node: NodeContext,
    entering: readonly EnteringEdge[],
  ): ConnectorResult<unknown> {
    const { edge } = this._arrivalOf(node, entering, []);
    const coming = entering.filter((e) => e.isComing).map((e) => e.edge);
    const late = this._late(node.state as MergeState | null, entering).filter(
      (l) => l === edge || coming.includes(l),
    );
    const index = late.indexOf(edge);
    if (index >= 0) {
      return { isHeld: true, state: this._lateState(late.filter((_, i) => i !== index)) };
    }
    return {
      output: { from: node.from ?? null },
      state: this._lateState([...late, ...coming]),
      cancelUpstream: true,
    };
  }

  /** The error of a run with no step and no wait left whose merge still holds arrivals. */
  problemOf(run: FlowRun, blueprint: BlueprintJson): RunError | undefined {
    for (const node of blueprint.nodes.filter((n) => n.connector === MERGE)) {
      const entering = blueprintGraph.entering(blueprint, node.id, run);
      const held = this._held((run.states[node.id] ?? null) as MergeState | null, entering);
      if (held.length > 0) {
        const missing = entering.filter((e) => !held.some((a) => a.edge === e.edge));
        const error = new MergeIncompleteError({
          id: run.id,
          node: node.id,
          missing: missing.map((e) => e.from).join(', '),
        });
        return runProblems.of(error, node.id);
      }
    }
    return undefined;
  }

  /** The arrivals `all` holds; those of an earlier version get the edges of their nodes. */
  private _held(state: MergeState | null, entering: readonly EnteringEdge[]): Arrival[] {
    const held: Arrival[] = [];
    if (state === null || state.isDone) {
      return held;
    }
    for (const [index, from] of state.arrived.entries()) {
      held.push({
        from,
        edge: state.edges?.[index] ?? this._edgeOf(from, entering, held),
        rounds: state.rounds?.[index] ?? {},
      });
    }
    return held;
  }

  /** The edges whose later arrival `any` still holds back. */
  private _late(state: MergeState | null, entering: readonly EnteringEdge[]): readonly number[] {
    if (state?.isDone !== true) {
      return [];
    }
    if (state.late !== undefined) {
      return state.late;
    }
    const arrived = this._held({ ...state, isDone: false }, entering);
    return entering.filter((e) => !arrived.some((a) => a.edge === e.edge)).map((e) => e.edge);
  }

  private _arrivalOf(
    node: NodeContext,
    entering: readonly EnteringEdge[],
    held: readonly Arrival[],
  ): Arrival {
    const from = node.from ?? '(start)';
    return {
      from,
      edge: node.edge ?? this._edgeOf(from, entering, held),
      rounds: node.rounds ?? {},
    };
  }

  /** The edge of an arrival known by its node only: the first of that node not held yet. */
  private _edgeOf(
    from: string,
    entering: readonly EnteringEdge[],
    held: readonly Arrival[],
  ): number {
    const own = entering.filter((e) => e.from === from);
    return (own.find((e) => !held.some((a) => a.edge === e.edge)) ?? own[0])?.edge ?? -1;
  }

  /** The rounds behind the branch that goes on from joined ones: the most of each. */
  private _joined(all: readonly Rounds[]): Rounds {
    const most: Record<string, number> = {};
    for (const [node, round] of all.flatMap((r) => Object.entries(r))) {
      most[node] = Math.max(most[node] ?? 0, round);
    }
    return most;
  }

  private _stateOf(arrivals: readonly Arrival[]): MergeState {
    return {
      arrived: arrivals.map((a) => a.from),
      edges: arrivals.map((a) => a.edge),
      rounds: arrivals.map((a) => a.rounds),
      isDone: false,
    };
  }

  private _lateState(late: readonly number[]): MergeState {
    return { arrived: [], isDone: late.length > 0, late };
  }
}

/** The rounds of merges; never exported from the package. */
export const mergeRounds = new MergeRounds();
