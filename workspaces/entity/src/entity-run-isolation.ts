import { entityContext } from '@leyyo/entity';
import type { FlowIsolation } from '@leyyo/flow-engine';

/**
 * The isolation of the engine's runs from `entityContext` of `@leyyo/entity`: a run keeps the
 * isolation values of the call that starts it, and its steps run in them
 * (`entityContext.runIn`), so a run that goes on in a job, a wake or another pod never writes as
 * no tenant or as another one. The human tasks of `FlowTaskEntity` keep the same values.
 */
class EntityRunIsolation implements FlowIsolation {
  /** The isolation values of the active call (`entityContext.isolationValues()`). */
  capture(): Readonly<Record<string, string>> | undefined {
    return entityContext.isolationValues();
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
}

/** The isolation of the runs and tasks, read from and given back to `entityContext`. */
export const entityRunIsolation = new EntityRunIsolation();
