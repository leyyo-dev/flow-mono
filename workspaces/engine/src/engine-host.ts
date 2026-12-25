import { DeveloperError } from '@leyyo/core';
import type { BlueprintJson } from '@leyyo/flow-types';
import type {
  BlueprintStore,
  FlowRun,
  InboxEntry,
  RunCaller,
  RunStore,
  StartOptions,
} from './run-types.ts';

/** A run to start: its options, its id, who called it and the isolation it runs in. */
export interface StartRequest {
  readonly options: StartOptions;
  readonly id: string;
  readonly caller?: RunCaller;
  readonly isolation: Readonly<Record<string, string>> | undefined;
}

/** What the calls and the tasks need of the engine; the engine binds it when it loads. */
interface EngineHost {
  runs(): RunStore;
  blueprints(): BlueprintStore;
  maxCallDepth(): number;
  maxCalledRuns(): number;
  startRun(blueprint: BlueprintJson, request: StartRequest): Promise<FlowRun>;
  /**
   * Writes the entry into the run's inbox and takes it: at once when the run waits, else by its
   * driver before it lets the run go.
   */
  deliver(runId: string, entry: Omit<InboxEntry, 'id'>): Promise<FlowRun | undefined>;
  /** The application starts: runs are driven (again). */
  resume(): void;
  /** The application stops: no step begins any more, the running ones are waited for. */
  drain(timeoutMs?: number): Promise<void>;
}

/** The engine, as the parts that the engine itself loads reach it. */
class EngineHostRef {
  private _host: EngineHost | undefined;

  bind(host: EngineHost): void {
    this._host = host;
  }

  get(): EngineHost {
    if (this._host === undefined) {
      throw new DeveloperError('leyyo.flow.engine.unbound-host', 'The engine is not loaded', {});
    }
    return this._host;
  }

  /** Whether a run still waits for a signal. */
  async isWaiting(
    runId: string,
    signal: { readonly name: string; readonly key: string },
  ): Promise<boolean> {
    const run = await this.get().runs().find(runId);
    return (run?.waits ?? []).some(
      (w) => w.signal?.name === signal.name && w.signal.key === signal.key,
    );
  }

  /** Ends the wait of a run for a signal with a port of its own (a button, a callee's end). */
  answer(
    runId: string,
    signal: { readonly name: string; readonly key: string },
    output: unknown,
    port: string,
  ): Promise<FlowRun | undefined> {
    return this.get().deliver(runId, { signal, output, port });
  }
}

/**
 * The engine for its own parts.
 * @internal
 */
export const engineHost = new EngineHostRef();
