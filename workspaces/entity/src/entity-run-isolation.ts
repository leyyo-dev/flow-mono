import { DeveloperError } from '@leyyo/core';
import { entityContext, repositories } from '@leyyo/entity';
import type { FlowIsolation } from '@leyyo/flow-engine';

/**
 * The isolation of the engine's runs from `entityContext` of `@leyyo/entity`: a run keeps the
 * isolation values of the call that starts it, and its steps run in them
 * (`entityContext.runIn`), so a run that goes on in a job, a wake or another pod never writes as
 * no tenant or as another one. The human tasks of `entityTaskStore` keep the same values.
 */
class EntityRunIsolation implements FlowIsolation {
  /**
   * The isolation values of the active call: one per isolation name of the repositories of the
   * process (`definition.isolation`), as `entityContext.isolation` answers it; a name nothing
   * reads, or that has no value in the call, is left out. `undefined` without any.
   */
  capture(): Readonly<Record<string, string>> | undefined {
    const names = new Set(repositories.list().flatMap((r) => r.definition.isolation));
    const values: Record<string, string> = {};
    for (const name of names) {
      const value = this._valueOf(name);
      if (value !== undefined && value !== '') {
        values[name] = value;
      }
    }
    return Object.keys(values).length === 0 ? undefined : values;
  }

  runIn<T>(isolation: Readonly<Record<string, string>>, work: () => Promise<T>): Promise<T> {
    return entityContext.runIn(isolation, work);
  }

  /**
   * The key of isolation values, as a task record keeps it: the names sorted, `name=value` joined
   * with `;`, each part URI-encoded; `''` for none.
   */
  keyOf(isolation: Readonly<Record<string, string>> | undefined): string {
    return Object.entries(isolation ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join(';');
  }

  /** The value of one isolation in the call; `undefined` when nothing reads it. */
  private _valueOf(name: string): string | undefined {
    try {
      return entityContext.isolation(name);
    } catch (e) {
      if (e instanceof DeveloperError && e.code === 'leyyo.entity.no-isolation-reader') {
        return undefined;
      }
      throw e;
    }
  }
}

/** The isolation of the runs and tasks, read from and given back to `entityContext`. */
export const entityRunIsolation = new EntityRunIsolation();
