import { DeveloperError, getFqn } from '@leyyo/core';
import { RunStepLimitError } from './errors/run-step-limit.error.ts';
import { RunTakeOverLimitError } from './errors/run-take-over-limit.error.ts';
import type { FlowRun, QueueEntry, RunError } from './run-types.ts';

/** The errors a run fails with when the engine, not a step, stops it. */
class RunProblems {
  /** Why a step cannot run: the run took `maxSteps`, or its queue names an unknown node. */
  stepOf(run: FlowRun, entry: QueueEntry, maxSteps: number): RunError {
    return run.steps >= maxSteps
      ? this.of(new RunStepLimitError({ id: run.id, maxSteps }), entry.node)
      : {
          name: getFqn(DeveloperError) ?? DeveloperError.name,
          message: `The queue names the node ${entry.node}, which the blueprint does not have`,
          node: entry.node,
        };
  }

  /** Why a run taken over once more fails: it went past `maxTakeOvers` on the same step. */
  takeOverOf(run: FlowRun, maxTakeOvers: number): RunError {
    const limit = new RunTakeOverLimitError({ id: run.id, maxTakeOvers });
    return this.of(limit, run.queue[0]?.node ?? '');
  }

  /** A run's error of an error of this package: its class by FQN, its message, its node. */
  of(error: Error, node: string): RunError {
    const cls = error.constructor as abstract new (...args: never[]) => unknown;
    return { name: getFqn(cls) ?? error.name, message: error.message, node };
  }
}

/**
 * The problems of runs.
 * @internal
 */
export const runProblems = new RunProblems();
