import { Injectable, logger, OnDrain, OnServe } from '@leyyo/core';
import type { BlueprintJson } from '@leyyo/flow-types';
import { blueprintCheck } from './blueprint-check.ts';
import { flowConnectors } from './flow-connectors.ts';
import type { FlowRun } from './run-types.ts';

const log = logger.named('leyyo.flow.engine.FlowTriggers');

/** A trigger that listens: its flow, its node, and how to stop it. */
interface Listening {
  readonly flow: string;
  readonly node: string;
  readonly stop: () => Promise<void>;
}

/** What the triggers need of the engine: starting a run, reading a secret. */
interface TriggerEngine {
  start(blueprint: BlueprintJson, options: { readonly input: unknown }): Promise<FlowRun>;
  secret(key: string): string | undefined;
}

/**
 * The flows whose triggers listen: an activated flow's triggers start listening when the
 * application is ready (`FlowTriggerHost`) and stop at the drain; each emit starts a run.
 */
class FlowTriggers {
  private readonly _active = new Map<string, BlueprintJson>();
  private _listening: Listening[] = [];
  private _isOn = false;
  private _engine: TriggerEngine | undefined;

  /** Set by the engine when it loads. */
  bind(engine: TriggerEngine): void {
    this._engine = engine;
  }

  async activate(blueprint: BlueprintJson): Promise<void> {
    blueprintCheck.check(blueprint);
    const ref = `${blueprint.fqn}@${String(blueprint.version)}`;
    await this.deactivate(ref);
    this._active.set(ref, blueprint);
    if (this._isOn) {
      await this._listen(blueprint);
    }
  }

  async deactivate(ref: string): Promise<void> {
    this._active.delete(ref);
    const [stopping, kept] = this._split((l) => l.flow === ref);
    this._listening = kept;
    await this._stopAll(stopping);
  }

  async listen(): Promise<void> {
    if (this._isOn) {
      return;
    }
    this._isOn = true;
    for (const blueprint of this._active.values()) {
      await this._listen(blueprint);
    }
  }

  async unlisten(): Promise<void> {
    this._isOn = false;
    const stopping = this._listening;
    this._listening = [];
    await this._stopAll(stopping);
  }

  /** Forgets the flows and stops what still listens, without waiting for it; only for tests. */
  $testReset(): void {
    const stopping = this._listening;
    this._active.clear();
    this._listening = [];
    this._isOn = false;
    void this._stopAll(stopping);
  }

  /** Starts the triggers of the flow: its start nodes whose connector is a trigger. */
  private async _listen(blueprint: BlueprintJson): Promise<void> {
    const flow = `${blueprint.fqn}@${String(blueprint.version)}`;
    for (const node of blueprint.nodes) {
      const spec = flowConnectors.find(node.connector);
      const engine = this._engine;
      if (spec?.kind !== 'trigger' || spec.listen === undefined || engine === undefined) {
        continue;
      }
      const secrets: Record<string, string> = {};
      for (const key of spec.secrets ?? []) {
        const value = engine.secret(key);
        if (value !== undefined) {
          secrets[key] = value;
        }
      }
      const stop = await spec.listen({
        secrets,
        emit: async (output) => {
          await engine.start(blueprint, { input: output });
        },
      });
      this._listening.push({ flow, node: node.id, stop });
      log.info('a trigger of a flow listens', { flow, node: node.id });
    }
  }

  private _split(isOut: (l: Listening) => boolean): [Listening[], Listening[]] {
    return [this._listening.filter(isOut), this._listening.filter((l) => !isOut(l))];
  }

  private async _stopAll(listening: readonly Listening[]): Promise<void> {
    for (const l of listening) {
      try {
        await l.stop();
      } catch (e) {
        log.warn('a trigger of a flow did not stop cleanly', e, { flow: l.flow, node: l.node });
      }
    }
  }
}

/**
 * The triggers of the activated flows.
 * @internal
 */
export const flowTriggers = new FlowTriggers();

/**
 * Starts the triggers of the activated flows once the checks of the start passed (`@OnServe`,
 * common-1774) and stops them at the drain. Joins the application when the package is imported.
 */
@Injectable()
export class FlowTriggerHost {
  /** Starts listening. */
  @OnServe()
  start(): Promise<void> {
    return flowTriggers.listen();
  }

  /** Stops listening. */
  @OnDrain()
  stop(): Promise<void> {
    return flowTriggers.unlisten();
  }
}
