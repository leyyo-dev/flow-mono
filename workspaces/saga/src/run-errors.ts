import { BaseError, getFqn } from '@leyyo/core';
import type { SagaRunError } from './saga-run.ts';

/**
 * The name a run keeps for an error: the FQN of its class (`leyyo.core.ConflictError`), as the
 * error answers carry it and `findByFqn` revives it; the class name for a class without an FQN, and
 * the `typeof` of a thrown value that is not an error.
 */
export function errorNameOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return typeof error;
  }
  return getFqn(error.constructor) ?? error.name;
}

/** The error of a step as a run keeps it. */
export function errorOf(error: unknown, step?: string): SagaRunError {
  return {
    ...(step === undefined ? {} : { step }),
    name: errorNameOf(error),
    message: BaseError.cast(error).message,
  };
}
