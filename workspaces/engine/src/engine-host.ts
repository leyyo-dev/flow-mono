import { DeveloperError } from '@leyyo/core';
import type { BlueprintJson } from '@leyyo/flow-types';
import type {
  BlueprintStore,
  FlowRun,
  RunCaller,
  RunError,
  RunStore,
  StartOptions,
  WaitEntry,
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
  /** Ends one wait of a run with an output and the port to leave by, then drives the run. */
  resume(run: FlowRun, wait: WaitEntry, output: unknown, port: string): Promise<FlowRun>;
  fail(run: FlowRun, error: RunError): Promise<FlowRun>;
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
  async answer(
    runId: string,
    signal: { readonly name: string; readonly key: string },
    output: unknown,
    port: string,
  ): Promise<FlowRun | undefined> {
    const host = this.get();
    const run = await host.runs().find(runId);
    const wait = run?.waits.find(
      (w) => w.signal?.name === signal.name && w.signal.key === signal.key,
    );
    return run === undefined || wait === undefined ? run : host.resume(run, wait, output, port);
  }
}

/**
 * The engine for its own parts.
 * @internal
 */
export const engineHost = new EngineHostRef();
