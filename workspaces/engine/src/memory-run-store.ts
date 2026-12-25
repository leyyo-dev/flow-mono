import type { BlueprintJson } from '@leyyo/flow-types';
import { RunChangedError } from './errors/run-changed.error.ts';
import type { BlueprintStore, FlowRun, KeptSignal, RunStore } from './run-types.ts';
import { runWaits } from './run-waits.ts';

/** Runs in the memory of one process: for tests and flows that need not survive a restart. */
class MemoryRunStore implements RunStore {
  private readonly _runs = new Map<string, string>();
  private readonly _signals = new Map<string, string>();

  insert(run: FlowRun): Promise<void> {
    if (this._runs.has(run.id)) {
      return Promise.reject(new RunChangedError({ id: run.id, revision: run.revision }));
    }
    this._runs.set(run.id, JSON.stringify(run));
    return Promise.resolve();
  }

  find(id: string): Promise<FlowRun | undefined> {
    const json = this._runs.get(id);
    return Promise.resolve(json === undefined ? undefined : (JSON.parse(json) as FlowRun));
  }

  /** Reads and writes without a pause between, so two updates of one revision never both pass. */
  update(run: FlowRun): Promise<FlowRun> {
    const json = this._runs.get(run.id);
    const stored = json === undefined ? undefined : (JSON.parse(json) as FlowRun);
    if (stored?.revision !== run.revision) {
      return Promise.reject(new RunChangedError({ id: run.id, revision: run.revision }));
    }
    const next = JSON.stringify({ ...run, revision: run.revision + 1 });
    this._runs.set(run.id, next);
    return Promise.resolve(JSON.parse(next) as FlowRun);
  }

  findWaiting(signal: { readonly name: string; readonly key: string }): Promise<FlowRun[]> {
    return Promise.resolve(
      this._all().filter(
        (r) =>
          (r.status === 'waiting' || r.status === 'running') &&
          r.waits.some((w) => w.signal?.name === signal.name && w.signal.key === signal.key),
      ),
    );
  }

  findStale(now: string): Promise<FlowRun[]> {
    return Promise.resolve(
      this._all().filter(
        (r) => r.status === 'running' && r.leaseUntil !== undefined && r.leaseUntil < now,
      ),
    );
  }

  findDue(now: string): Promise<FlowRun[]> {
    return Promise.resolve(
      this._all().filter((r) => {
        const at = runWaits.dueAt(r);
        return at !== undefined && at <= now;
      }),
    );
  }

  keepSignal(signal: KeptSignal): Promise<void> {
    this._signals.set(signal.id, JSON.stringify(signal));
    return Promise.resolve();
  }

  findSignal(id: string): Promise<KeptSignal | undefined> {
    const json = this._signals.get(id);
    return Promise.resolve(json === undefined ? undefined : (JSON.parse(json) as KeptSignal));
  }

  dropSignal(id: string): Promise<boolean> {
    return Promise.resolve(this._signals.delete(id));
  }

  dropSignals(before: string): Promise<void> {
    for (const [id, json] of this._signals) {
      if ((JSON.parse(json) as KeptSignal).keptAt < before) {
        this._signals.delete(id);
      }
    }
    return Promise.resolve();
  }

  private _all(): FlowRun[] {
    return [...this._runs.values()].map((json) => JSON.parse(json) as FlowRun);
  }
}

/** Blueprints in the memory of one process. */
class MemoryBlueprintStore implements BlueprintStore {
  private readonly _blueprints = new Map<string, string>();

  /** Keeps a version as it was saved first: a version never changes. */
  save(blueprint: BlueprintJson): Promise<void> {
    const ref = `${blueprint.fqn}@${String(blueprint.version)}`;
    if (!this._blueprints.has(ref)) {
      this._blueprints.set(ref, JSON.stringify(blueprint));
    }
    return Promise.resolve();
  }

  find(ref: string): Promise<BlueprintJson | undefined> {
    const json = this._blueprints.get(ref);
    return Promise.resolve(json === undefined ? undefined : (JSON.parse(json) as BlueprintJson));
  }

  /** In memory every kept version is published: the highest one. */
  findLatest(fqn: string): Promise<BlueprintJson | undefined> {
    const versions = [...this._blueprints.values()]
      .map((json) => JSON.parse(json) as BlueprintJson)
      .filter((b) => b.fqn === fqn)
      .sort((a, b) => b.version - a.version);
    return Promise.resolve(versions[0]);
  }
}

/**
 * A new store of runs in memory (`flowRunStores.attachMemory()`); its runs are lost on restart.
 * @internal
 */
export function memoryRunStore(): RunStore {
  return new MemoryRunStore();
}

/**
 * A new store of blueprints in memory (`flowBlueprintStores.attachMemory()`).
 * @internal
 */
export function memoryBlueprintStore(): BlueprintStore {
  return new MemoryBlueprintStore();
}
