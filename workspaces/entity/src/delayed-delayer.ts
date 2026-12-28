import { DeveloperError, Fqn } from '@leyyo/core';
import { BaseDelayedJob, DelayedJob, delayedJobs, type DelayedJobContext } from '@leyyo/delayed';
import type { FlowDelayer } from '@leyyo/flow';
import { FQN } from './leyyo/namespace.ts';

/** The data of a wake job: the delayer that wakes, and what. */
interface WakeData {
  readonly delayer: string;
  readonly target: string;
  readonly at: string;
}

/** The wakes of the delayers this process made, by name. */
const wakes = new Map<string, (target: string, at: string) => Promise<unknown>>();

/** Wakes a target of a delayer at its time; survives restarts, runs once across pods. */
@DelayedJob({ description: 'a wake of a flow delayer' })
@Fqn(FQN)
class FlowWakeJob extends BaseDelayedJob<WakeData> {
  override async run(ctx: DelayedJobContext<WakeData>): Promise<void> {
    const wake = wakes.get(ctx.data.delayer);
    if (wake === undefined) {
      const problem = `no delayer ${ctx.data.delayer} is made in this process`;
      throw new DeveloperError('leyyo.flow.entity.unknown-delayer', problem, {
        delayer: ctx.data.delayer,
        problem,
        hint: 'A wake runs on the pod that picks its job, which makes the delayer too.',
        fix: 'Make the delayer with delayedDelayer in every process that runs delayed jobs.',
      });
    }
    await wake(ctx.data.target, ctx.data.at);
  }
}

/**
 * A delayer on delayed jobs of `@leyyo/delayed`: `delayedDelayer('leyyo.flow.engine', (id, at) =>
 * flowEngine.wake(id, new Date(at)))`. The name finds the wake on the pod that runs the job.
 */
export function delayedDelayer(
  name: string,
  wake: (target: string, at: string) => Promise<unknown>,
): FlowDelayer {
  wakes.set(name, wake);
  return {
    schedule: async (target: string, at: string): Promise<void> => {
      await delayedJobs.schedule(FlowWakeJob, {
        runAt: at,
        data: { delayer: name, target, at },
        key: `flow-wake:${name}:${target}:${at}`,
      });
    },
  };
}
