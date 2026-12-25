/** The limits of the code of blueprints. */
export interface CodeLimits {
  /** How long one run may take; 100 by default. */
  readonly timeoutMs?: number;
  /** How much memory one run may take; 16 MiB by default. */
  readonly memoryBytes?: number;
}

/**
 * Code typed into blueprints, off by default: JavaScript run in QuickJS on WebAssembly, one fresh
 * sandbox per run, with no network, no files, no timers and no host objects. It runs in a worker
 * thread, so the requests of the service go on meanwhile.
 */
export interface FlowCode {
  /** Whether the application switched it on. */
  readonly isEnabled: boolean;
  /**
   * The permission the application's access control grants to those who may write code into a
   * blueprint: `leyyo.flow.code.write`. leyyo names it; the application checks it where a
   * blueprint is saved.
   */
  readonly permission: string;
  /** Switches it on and attaches the `Code` node; called again, it changes the limits. */
  enable(limits?: CodeLimits): void;
  /**
   * Runs the body of a function of `input` and answers what it returns, as JSON.
   * @throws {DeveloperError} `leyyo.flow.code.disabled` when it is not switched on.
   * @throws {CodeLimitError} past the time, memory or stack limit.
   * @throws {CodeFailedError} when the code throws.
   */
  run(code: string, input?: unknown): Promise<unknown>;
}
