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

/** What the calls and the tasks need of the engine; the engine binds it when it loads. */
interface EngineHost {
  runs(): RunStore;
  blueprints(): BlueprintStore;
  maxCallDepth(): number;
  startRun(
    blueprint: BlueprintJson,
    options: StartOptions,
    id: string,
    caller: RunCaller,
  ): Promise<FlowRun>;
  /**
   * Writes the entry into the run's inbox and takes it: at once when the run waits, else by its
   * driver before it lets the run go.
   */
  deliver(runId: string, entry: Omit<InboxEntry, 'id'>): Promise<FlowRun | undefined>;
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
