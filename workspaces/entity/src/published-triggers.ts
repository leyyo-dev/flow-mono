import { logger } from '@leyyo/core';
import { flowRecoveries } from '@leyyo/flow';
import { flowConnectors, flowEngine } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';
import { publishedWithTriggers } from './entity-blueprint-store.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('PublishedTriggers'));

/**
 * The triggers of the published flows in this process. Publishing and archiving happen in one pod;
 * the others, and one that starts later, follow the records: a round of the flow recovery lets the
 * triggers of every published flow listen and stops those of the flows no longer published.
 */
class PublishedTriggers {
  /** The flows this class or `flowBlueprints` activated here; never one the code activates. */
  private readonly _refs = new Set<string>();
  /** The flows whose activation failed, so each is logged once. */
  private readonly _failed = new Set<string>();

  /** Whether the flow starts by a trigger, as this process knows its connectors. */
  hasTrigger(blueprint: BlueprintJson): boolean {
    return blueprint.nodes.some((n) => flowConnectors.find(n.connector)?.kind === 'trigger');
  }

  async activate(blueprint: BlueprintJson): Promise<void> {
    await flowEngine.activate(blueprint);
    this._refs.add(this._refOf(blueprint));
  }

  async deactivate(ref: string): Promise<void> {
    this._refs.delete(ref);
    await flowEngine.deactivate(ref);
  }

  /** One round: what listens here becomes what is published. */
  async follow(signal?: AbortSignal): Promise<void> {
    const published = await publishedWithTriggers();
    if (published === undefined) {
      return;
    }
    const refs = new Set(published.map((b) => this._refOf(b)));
    for (const ref of [...this._refs].filter((r) => !refs.has(r))) {
      await this.deactivate(ref);
      log.info('a flow is no longer published; its triggers stop here too', { flow: ref });
    }
    for (const blueprint of published) {
      signal?.throwIfAborted();
      const ref = this._refOf(blueprint);
      if (flowEngine.isActive(ref)) {
        continue;
      }
      try {
        await this.activate(blueprint);
        this._failed.delete(ref);
      } catch (e) {
        if (!this._failed.has(ref)) {
          this._failed.add(ref);
          log.error('a published flow does not listen here; each round tries again', e, {
            flow: ref,
          });
        }
      }
    }
  }

  private _refOf(blueprint: BlueprintJson): string {
    return `${blueprint.fqn}@${String(blueprint.version)}`;
  }
}

/**
 * The triggers of the published flows.
 * @internal
 */
export const publishedTriggers = new PublishedTriggers();

flowRecoveries.register('leyyo.flow.entity.triggers', async (_now, signal) => {
  await publishedTriggers.follow(signal);
  return 0;
});
