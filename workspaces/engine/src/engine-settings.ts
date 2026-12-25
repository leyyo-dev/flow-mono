import { config } from '@leyyo/core';
import { FlowEngineConfig } from './config/flow-engine.config.ts';
import type { FlowEngineOptions } from './run-types.ts';

/** The defaults of `FlowEngineOptions`. */
const DEFAULTS: Required<FlowEngineOptions> = {
  maxSteps: 1000,
  leaseMs: 60_000,
  maxCallDepth: 20,
  maxCalledRuns: 10_000,
  maxTakeOvers: 3,
  stepTimeoutMs: 60_000,
  handOffMs: 900_000,
  signalKeepMs: 7 * 86_400_000,
};

/**
 * The settings of an engine: the defaults, then `configure(...)`, then the `FLOW_ENGINE_*` keys of
 * `FlowEngineConfig` that are set, read where they are used.
 */
export class EngineSettings {
  private _options: Required<FlowEngineOptions> = { ...DEFAULTS };

  /** The steps a run may take. */
  get maxSteps(): number {
    return this._options.maxSteps;
  }

  /** How long a process holds a run without renewing. */
  get leaseMs(): number {
    return this._options.leaseMs;
  }

  /** How deep flows may call flows. */
  get maxCallDepth(): number {
    return this._options.maxCallDepth;
  }

  /** How many runs may be called below one root; `FLOW_ENGINE_MAX_CALLED_RUNS` first. */
  get maxCalledRuns(): number {
    return this._keys()?.maxCalledRuns ?? this._options.maxCalledRuns;
  }

  /** How many take-overs a step may cause; `FLOW_ENGINE_MAX_TAKE_OVERS` first. */
  get maxTakeOvers(): number {
    return this._keys()?.maxTakeOvers ?? this._options.maxTakeOvers;
  }

  /** The time of a step whose connector gives none; `FLOW_ENGINE_STEP_TIMEOUT_MS` first. */
  get stepTimeoutMs(): number {
    return this._keys()?.stepTimeoutMs ?? this._options.stepTimeoutMs;
  }

  /** How long a queued run's job may wait; `FLOW_ENGINE_HAND_OFF_MS` first. */
  get handOffMs(): number {
    return this._keys()?.handOffMs ?? this._options.handOffMs;
  }

  /** How long an early signal is kept; `FLOW_ENGINE_SIGNAL_KEEP_MS` first. */
  get signalKeepMs(): number {
    return this._keys()?.signalKeepMs ?? this._options.signalKeepMs;
  }

  /** Takes the options that are given; the others stay. */
  configure(options: FlowEngineOptions): void {
    const given = Object.entries(options).filter(([, value]) => value !== undefined);
    this._options = { ...this._options, ...Object.fromEntries(given) };
  }

  /** Back to the defaults. */
  reset(): void {
    this._options = { ...DEFAULTS };
  }

  private _keys(): FlowEngineConfig | undefined {
    return config.isLoaded ? config.get(FlowEngineConfig) : undefined;
  }
}
