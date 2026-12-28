import type { FlowRun } from './run-types.ts';

/**
 * How the isolation (the tenant) of the call that starts a run is kept with the run and given back
 * to its steps: a run goes on outside that call (a wake, a signal, a take-over by `recover`, a
 * queue's job), where no call carries the tenant. `flowEngine.use({ isolation })`;
 * `entityRunIsolation()` of `@leyyo/flow-entity` answers it from `entityContext`.
 */
export interface FlowIsolation {
  /**
   * The isolation values of the active call (`{ tenant: 'acme' }`), kept in the run when it starts;
   * `undefined` or `{}` for none; an empty value is none too.
   */
  capture(): Readonly<Record<string, string>> | undefined;
  /**
   * Runs `work` with the isolation values of a run: the values its steps read and write in. A name
   * the active call has and the run lacks comes as `''`: no value, so the work of a run without a
   * tenant never runs in the tenant of the call that goes on with it.
   */
  runIn<T>(isolation: Readonly<Record<string, string>>, work: () => Promise<T>): Promise<T>;
}

/** The isolation of the engine: what a new run keeps, and the scope a step of a run runs in. */
class RunIsolation {
  private _isolation: FlowIsolation | undefined;

  /** Attaches how the isolation is read and given back; `undefined` keeps the one attached. */
  use(isolation: FlowIsolation | undefined): void {
    this._isolation = isolation ?? this._isolation;
  }

  /** The isolation values a new run keeps; `undefined` without any. */
  capture(): Readonly<Record<string, string>> | undefined {
    const values = this._isolation?.capture();
    const given = Object.entries(values ?? {}).filter(([, value]) => value !== '');
    return given.length === 0 ? undefined : Object.fromEntries(given);
  }

  /**
   * Runs a step's work in the isolation its run keeps. Never in another one: a run of tenant A
   * runs as A wherever it goes on, also when the process that goes on with it serves tenant B, and
   * a run without a tenant as none.
   */
  run<T>(run: Pick<FlowRun, 'isolation'>, work: () => Promise<T>): Promise<T> {
    const none = Object.keys(this.capture() ?? {}).map((name) => [name, ''] as const);
    const values = { ...Object.fromEntries(none), ...run.isolation };
    return this._isolation === undefined || Object.keys(values).length === 0
      ? work()
      : this._isolation.runIn(values, work);
  }

  /**
   * Whether the active call may see and move the run: a call without isolation values (a job, a
   * timer, the system, an application without tenants) any run; a call with them only a run of
   * the same values, never one of another tenant or one without a tenant.
   */
  isOwn(run: FlowRun): boolean {
    const own = this.capture();
    return own === undefined || this.keyOf(own) === this.keyOf(run.isolation);
  }

  /** The run when the active call may see it (`isOwn`); `undefined` otherwise or without one. */
  own(run: FlowRun | undefined): FlowRun | undefined {
    return run !== undefined && this.isOwn(run) ? run : undefined;
  }

  /** The isolation values as one text, the names sorted; the same text for equal values. */
  keyOf(values: Readonly<Record<string, string>> | undefined): string {
    return JSON.stringify(
      Object.entries(values ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  }

  /** Forgets the attached isolation. Only for tests. */
  $testReset(): void {
    this._isolation = undefined;
  }
}

/** The isolation of the engine's runs. */
export const runIsolation = new RunIsolation();
