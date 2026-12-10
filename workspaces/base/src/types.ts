/** Takes over the runs of one kind whose owner died; answers how many it took over. */
export type Recovery = (now: Date, signal?: AbortSignal) => Promise<number>;

/** The recoveries of the kinds of runs (the engine's runs, the sagas' runs). */
export interface FlowRecoveries {
  /**
   * Registers the recovery of a kind of runs, by name; `FlowHost` runs it every round.
   * @throws {DeveloperError} `leyyo.flow.duplicate-recovery` for a name registered already.
   */
  register(name: string, recovery: Recovery): void;
  /** Runs recoveries in order until aborted; one that fails is logged and the others still run. */
  runAll(now?: Date, signal?: AbortSignal): Promise<number>;
  /** Forgets the recoveries the application registered; Leyyo's own stay. Only for tests. */
  $testReset(): void;
}

/**
 * Wakes something at a time: a waiting run, a timeout. The application attaches one that survives
 * restarts (delayed jobs); `timerDelayer` uses timers of this process.
 */
export interface FlowDelayer {
  /**
   * Calls the wake of `target` with `at` at that time (ISO 8601) or a little after; the wake judges
   * by `at`, so a late or early clock does not lose it.
   */
  schedule(target: string, at: string): Promise<void>;
}

/**
 * Hands work to the pods of the service through a queue: a worker of the application takes a
 * target and drives it (`flowEngine.drive(runId)`). Without one, the process that asks drives.
 */
export interface FlowQueue {
  /** Adds the target to the queue; a target added twice may run twice, so driving is idempotent. */
  push(target: string): Promise<void>;
}
