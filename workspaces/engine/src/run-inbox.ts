import type { BlueprintJson } from '@leyyo/flow-types';
import { blueprintGraph } from './blueprint-graph.ts';
import { runWrites } from './run-writes.ts';
import { RunChangedError } from './errors/run-changed.error.ts';
import type { FlowRun, InboxEntry, RunError, RunStore, WaitEntry } from './run-types.ts';

/** What taking the inbox of a run did to it. */
interface Taken {
  /** The run with its matched waits ended, their outputs and edges, and no inbox. */
  readonly run: FlowRun;
  /** The error the run fails with: a called run failed and its node has no `error` edge. */
  readonly failure?: RunError;
}

/**
 * The inbox of a run: what comes for it is written into the run first, then taken in the same write
 * as its effect, under the run's revision; so an entry is never lost and never taken twice.
 */
class RunInbox {
  /** The waits of the run an entry ends: those of its signal, or those whose time is up at `at`. */
  matched(run: FlowRun, entry: InboxEntry): WaitEntry[] {
    const { at, signal } = entry;
    if (at !== undefined) {
      return run.waits.filter((w) => w.until !== undefined && w.until <= at);
    }
    if (signal === undefined) {
      return [];
    }
    return run.waits.filter((w) => w.signal?.name === signal.name && w.signal.key === signal.key);
  }

  /** The run with one more entry in its inbox. */
  added(run: FlowRun, entry: InboxEntry): FlowRun {
    return this.with(run, [...(run.inbox ?? []), entry]);
  }

  /** The run with these entries as its inbox; without the field when there are none. */
  with(run: FlowRun, entries: readonly InboxEntry[]): FlowRun {
    const rest = Object.fromEntries(
      Object.entries(run).filter(([key]) => key !== 'inbox'),
    ) as unknown as FlowRun;
    return entries.length === 0 ? rest : { ...rest, inbox: entries };
  }

  /**
   * Takes every entry of the inbox in its order: each ends the waits it matches (an entry that
   * matches none any more is dropped), and their nodes go on by the entry's port.
   */
  take(run: FlowRun, blueprint: BlueprintJson): Taken {
    let { waits, outputs, queue } = run;
    for (const entry of run.inbox ?? []) {
      const ended = this.matched({ ...run, waits }, entry);
      waits = waits.filter((w) => !ended.includes(w));
      for (const wait of ended) {
        if (entry.error !== undefined && !this._hasErrorEdge(blueprint, wait.node)) {
          const failed = this.with({ ...run, waits, outputs, queue }, []);
          return { run: failed, failure: entry.error };
        }
        const { output, port } = this._answerOf(entry, wait);
        outputs = { ...outputs, [wait.node]: runWrites.json(output) };
        queue = [...queue, ...blueprintGraph.targets(blueprint, wait.node, port, wait.rounds)];
      }
    }
    return { run: this.with({ ...run, waits, outputs, queue }, []) };
  }

  /**
   * Writes a run its driver read as `base`. An entry added to its inbox meanwhile, a run called
   * below it and counted, or a renewal of its lease whose answer was lost is no reason to stop: the
   * write is made again with it. Any other write first throws `RunChangedError`.
   */
  async save(runs: RunStore, next: FlowRun, base: FlowRun, signal?: AbortSignal): Promise<FlowRun> {
    for (let target = next; ;) {
      signal?.throwIfAborted();
      try {
        return await runs.update(target);
      } catch (e) {
        signal?.throwIfAborted();
        const stored = await this.rebased(runs, e, base);
        target = this.onto(next, base, stored);
      }
    }
  }

  /**
   * `next`, made from `base`, as a write on top of `held`, the run as it is stored since: with what
   * others added to it meanwhile, its inbox entries and its count of called runs. Every write that
   * takes over the revision of a run stored later goes through here, since that revision meets no
   * conflict that would tell what was added.
   */
  onto(next: FlowRun, base: FlowRun, held: FlowRun): FlowRun {
    const isOver = next.status !== 'running' && next.status !== 'waiting';
    return {
      ...this.with(next, isOver ? [] : this._merged(next, base, held)),
      ...(held.called === undefined ? {} : { called: held.called }),
      revision: held.revision,
    };
  }

  /**
   * The stored run after a failed write based on `base`, when it differs only by what `save` takes
   * over; else the error again.
   */
  async rebased(runs: RunStore, error: unknown, base: FlowRun): Promise<FlowRun> {
    const stored = error instanceof RunChangedError ? await runs.find(base.id) : undefined;
    if (stored === undefined || !this._isOnlyAdded(stored, base)) {
      throw error;
    }
    return stored;
  }

  /** Whether a run is stored with everything `run` has, whatever its revision. */
  isStored(stored: FlowRun | undefined, run: FlowRun): boolean {
    return stored !== undefined && this._isOnlyAdded(stored, run);
  }

  /** Whether `stored` differs from `base` only by what `save` takes over. */
  private _isOnlyAdded(stored: FlowRun, base: FlowRun): boolean {
    const known = new Set((base.inbox ?? []).map((e) => e.id));
    const isKept = (stored.inbox ?? []).filter((e) => known.has(e.id)).length === known.size;
    // Only the owner itself renews the lease of an owned run.
    const isRenewed = base.owner !== undefined;
    return isKept && this._key(stored, isRenewed) === this._key(base, isRenewed);
  }

  /** The inbox of a write based on `base`, with the entries added to `stored` since. */
  private _merged(next: FlowRun, base: FlowRun, stored: FlowRun): InboxEntry[] {
    const known = new Set((base.inbox ?? []).map((e) => e.id));
    return [...(next.inbox ?? []), ...(stored.inbox ?? []).filter((e) => !known.has(e.id))];
  }

  /** The output and the port of a wait an entry ends. */
  private _answerOf(entry: InboxEntry, wait: WaitEntry): { output: unknown; port: string } {
    if (entry.at !== undefined) {
      return { output: null, port: wait.onTime };
    }
    if (entry.error !== undefined) {
      return { output: { error: entry.error }, port: 'error' };
    }
    return { output: entry.output ?? null, port: entry.port ?? wait.onSignal };
  }

  private _hasErrorEdge(blueprint: BlueprintJson, node: string): boolean {
    return blueprint.edges.some((e) => e.source === node && e.sourcePort === 'error');
  }

  /** The run without its inbox, its count of calls, its revision and (`isRenewed`) its lease. */
  private _key(run: FlowRun, isRenewed: boolean): string {
    const lease = isRenewed ? { leaseUntil: undefined } : {};
    const rest = { ...run, ...lease, inbox: undefined, called: undefined, revision: undefined };
    // The keys sorted: equal for equal runs.
    return JSON.stringify(rest, (_key, value) =>
      typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
              a < b ? -1 : a > b ? 1 : 0,
            ),
          )
        : (value as unknown),
    );
  }
}

/**
 * The inboxes of runs.
 * @internal
 */
export const runInbox = new RunInbox();
