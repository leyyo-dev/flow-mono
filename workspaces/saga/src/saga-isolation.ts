import { DeveloperError } from '@leyyo/core';
import { entityContext, RecordNotFoundError } from '@leyyo/entity';
import { FQN } from './leyyo/namespace.ts';

/** What a run keeps of the call that started it. */
interface Isolated {
  readonly isolation?: Readonly<Record<string, string>>;
}

/**
 * The isolation (the tenant) of a saga run: the values of the call that starts it, kept in the run
 * and given back to every step (`entityContext.runIn`), so a run taken over by `recover`, woken or
 * signalled never runs its commands as no tenant or as another one (finding 11b-50 of the review
 * of 2026-11-30). Only the isolation values are kept, never the caller's identity or permissions:
 * a run that goes on later never acts as that user.
 */
class SagaIsolation {
  /** The isolation values of the active call (`entityContext.isolationValues()`). */
  capture(): Readonly<Record<string, string>> | undefined {
    return entityContext.isolationValues();
  }

  /**
   * Runs the work of a run in the isolation it keeps and in no other value of the call that moves
   * it: a run without a tenant that a tenant's event or a recovery in its call goes on with still
   * runs as no tenant.
   */
  run<T>(run: Isolated, work: () => Promise<T>): Promise<T> {
    const none = Object.fromEntries(Object.keys(this.capture() ?? {}).map((name) => [name, '']));
    return entityContext.runIn({ ...none, ...run.isolation }, work);
  }

  /**
   * Whether the active call may see and move the run: a call without isolation values (a job, the
   * system, an application without tenants) any run; a call with them only a run of the same
   * values, never one of another tenant or one without a tenant (finding 11b-41).
   */
  isOwn(run: Isolated): boolean {
    const own = this.capture();
    return own === undefined || this.keyOf(own) === this.keyOf(run.isolation);
  }

  /**
   * Refuses a run of another isolation found under the id a `start` was given: the id is taken,
   * and the run is never answered, nor its saga named.
   * @throws {DeveloperError} `leyyo.flow.saga.id-taken`.
   */
  refuseForeign(run: Isolated & { readonly id: string }, saga: string): void {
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

  /** The answer for a run that is missing or of another isolation: the caller cannot tell which. */
  notFound(id: string): RecordNotFoundError {
    return new RecordNotFoundError({ entity: FQN.of('SagaRun'), id });
  }

  /** The isolation values as one text, the names sorted; `''` for none. */
  keyOf(values: Readonly<Record<string, string>> | undefined): string {
    return JSON.stringify(
      Object.entries(values ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  }
}

/** The isolation of the saga runs, for the drivers of sagas (`@leyyo/flow-saga-temporal`). */
export const sagaIsolation = new SagaIsolation();
