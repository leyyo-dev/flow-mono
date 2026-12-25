import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { CodeFailedError } from './errors/code-failed.error.ts';
import { CodeLimitError } from './errors/code-limit.error.ts';
import type { SandboxAnswer, SandboxCall, SandboxFailure } from './messages.ts';

/** How long a worker may take to start. */
const MAX_START_MS = 10_000;
/** The sandbox stops its code at the time limit; this much later the worker itself is ended. */
const KILL_AFTER_MS = 1_000;
/** The longest timer of Node; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;
/** How long a worker with nothing to do is kept for the next code. */
const IDLE_MS = 60_000;
/** The most workers, each running one code at a time. */
const MAX_WORKERS = Math.max(1, Math.min(4, availableParallelism() - 1));

/** A code that waits for a worker or runs in one. */
interface Job {
  readonly call: SandboxCall;
  readonly resolve: (text: string) => void;
  readonly reject: (error: unknown) => void;
}

/** A worker, the code it runs, and the timer that ends it: too long at work, or idle. */
interface Lane {
  readonly worker: Worker;
  isReady: boolean;
  job: Job | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Runs the sandboxes in worker threads: QuickJS runs its code in one go, so on the main thread
 * every request of the service would wait until the code ends or meets its limit. The memory of a
 * sandbox lies in WebAssembly, which holds its own limit, so a thread is enough.
 */
class CodeWorkers {
  private readonly _lanes = new Set<Lane>();
  private readonly _waiting: Job[] = [];

  /**
   * The text a source answers in a fresh sandbox.
   * @throws {CodeLimitError} past the time, memory or stack limit.
   * @throws {CodeFailedError} when it throws, or its worker ends.
   */
  run(call: SandboxCall): Promise<string> {
    return new Promise((resolve, reject) => {
      this._waiting.push({ call, resolve, reject });
      this._next();
    });
  }

  /** Gives the waiting codes to free workers, starting one while there may be more. */
  private _next(): void {
    while (this._waiting.length > 0) {
      const lane =
        [...this._lanes].find((l) => l.job === undefined) ??
        (this._lanes.size < MAX_WORKERS ? this._open() : undefined);
      if (lane === undefined) {
        return;
      }
      lane.job = this._waiting.shift();
      clearTimeout(lane.timer);
      // Only a code that runs keeps the service alive.
      lane.worker.ref();
      if (lane.isReady) {
        this._post(lane);
      } else {
        lane.timer = setTimeout(() => {
          this._drop(lane, this._ended('its worker did not start'));
        }, MAX_START_MS);
      }
    }
  }

  private _open(): Lane {
    const url = import.meta.url;
    const entry = url.endsWith('.ts') ? './sandbox-main.ts' : './sandbox-main.js';
    // Nothing of the service goes along: no variables, no flags.
    const worker = new Worker(new URL(entry, url), { env: {}, execArgv: [] });
    const lane: Lane = { worker, isReady: false, job: undefined, timer: undefined };
    this._lanes.add(lane);
    worker.on('message', (answer: SandboxAnswer) => {
      if ('ready' in answer) {
        lane.isReady = true;
        this._post(lane);
      } else {
        this._settle(lane, answer);
      }
    });
    worker.on('error', (e) => {
      this._drop(lane, this._ended(e instanceof Error ? e.message : String(e)));
    });
    worker.on('exit', (code) => {
      this._drop(lane, this._ended(`its worker ended (${String(code)})`));
    });
    return lane;
  }

  /** Sends its code to a worker; its time runs from here, not from the start of the worker. */
  private _post(lane: Lane): void {
    const { job } = lane;
    clearTimeout(lane.timer);
    if (job === undefined) {
      return;
    }
    lane.worker.postMessage(job.call);
    const killMs = Math.min(MAX_TIMER_MS, job.call.limits.timeoutMs + KILL_AFTER_MS);
    lane.timer = setTimeout(() => {
      this._drop(lane, new CodeLimitError({ limit: 'time' }));
    }, killMs);
  }

  private _settle(lane: Lane, answer: Exclude<SandboxAnswer, { ready: true }>): void {
    const { job } = lane;
    clearTimeout(lane.timer);
    lane.job = undefined;
    lane.worker.unref();
    lane.timer = setTimeout(() => {
      this._drop(lane);
    }, IDLE_MS);
    lane.timer.unref();
    if ('failure' in answer) {
      job?.reject(this._errorOf(answer.failure));
    } else {
      job?.resolve(answer.text);
    }
    this._next();
  }

  /** Ends a worker and fails its code; the next one starts another worker. */
  private _drop(lane: Lane, error?: unknown): void {
    if (!this._lanes.delete(lane)) {
      return;
    }
    const { job } = lane;
    clearTimeout(lane.timer);
    lane.job = undefined;
    void lane.worker.terminate();
    job?.reject(error);
    this._next();
  }

  /** The error of the host for an error inside: a limit that stopped it, or the code's own. */
  private _errorOf({ name, message }: SandboxFailure): Error {
    const limit = message.includes('interrupted')
      ? 'time'
      : message.includes('out of memory')
        ? 'memory'
        : message.includes('stack overflow')
          ? 'stack'
          : undefined;
    return limit === undefined
      ? new CodeFailedError({ name, reason: message })
      : new CodeLimitError({ limit });
  }

  private _ended(reason: string): CodeFailedError {
    return new CodeFailedError({ name: 'Worker', reason });
  }
}

/** The workers the code of blueprints runs in; never exported from the package. */
export const codeWorkers = new CodeWorkers();
