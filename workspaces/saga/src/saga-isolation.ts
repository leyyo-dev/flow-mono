import { DeveloperError } from '@leyyo/core';
import { entityContext, repositories } from '@leyyo/entity';
import type { SagaRunRecord } from './saga-run.ts';

/**
 * The isolation (the tenant) of a saga run: the values of the call that starts it, kept in the run
 * and given back to every step (`entityContext.runIn`), so a run taken over by `recover`, woken or
 * signalled never runs its commands as no tenant or as another one (finding 11b-50 of the review
 * of 2026-11-30). Only the isolation values are kept, never the caller's identity or permissions:
 * a run that goes on later never acts as that user.
 */
class SagaIsolation {
  /**
   * The isolation values of the active call: one per isolation name of the repositories of the
   * process, as `entityContext.isolation` answers it; a name nothing reads, or without a value in
   * the call, is left out. `undefined` without any.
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

  /** Runs the work of a run in the isolation it keeps; as it is for a run without one. */
  run<T>(run: SagaRunRecord, work: () => Promise<T>): Promise<T> {
    return run.isolation === undefined ? work() : entityContext.runIn(run.isolation, work);
  }

  /**
   * Whether the active call may see and move the run: a call without isolation values (a job, the
   * system, an application without tenants) any run; a call with them only a run of the same
   * values, never one of another tenant or one without a tenant (finding 11b-41).
   */
  isOwn(run: SagaRunRecord): boolean {
    const own = this.capture();
    return own === undefined || this._keyOf(own) === this._keyOf(run.isolation);
  }

  /**
   * Refuses a run of another isolation found under the id a `start` was given: the id is taken,
   * and the run is never answered, nor its saga named.
   * @throws {DeveloperError} `leyyo.flow.saga.id-taken`.
   */
  refuseForeign(run: SagaRunRecord, saga: string): void {
    if (this.isOwn(run)) {
      return;
    }
    throw new DeveloperError(
      'leyyo.flow.saga.id-taken',
      `The id ${run.id} is a run of another tenant`,
      {
        id: run.id,
        saga,
        hint: 'The runs of every saga and every tenant share one collection, so an id names one run.',
        fix: 'Give the run an id of its own, with the tenant or a random part in it (`place-order-${tenantId}-${orderId}`), or leave the id out.',
      },
    );
  }

  /** The isolation values as one text, the names sorted; `''` for none. */
  private _keyOf(values: Readonly<Record<string, string>> | undefined): string {
    return JSON.stringify(
      Object.entries(values ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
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

/** The isolation of the saga runs. */
export const sagaIsolation = new SagaIsolation();
