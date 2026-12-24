import { fork, type ChildProcess } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { ExpressionFailedError } from './errors/expression-failed.error.ts';
import { ExpressionLimitError } from './errors/expression-limit.error.ts';
import type { JsonataFailure, EvaluatorAnswer, EvaluatorCall } from './messages.ts';

/** How long a process may take to start. */
const MAX_START_MS = 10_000;
/** How long one expression may run. */
const MAX_RUN_MS = 2_000;
/** The heap of a process, in megabytes. */
const MAX_HEAP_MB = 64;
/** The longest JSON of a value, in characters: it is read on the main thread. */
const MAX_JSON_LENGTH = 5_000_000;
/** How long a process with nothing to do is kept for the next expression. */
const IDLE_MS = 60_000;
/** The most processes, each running one expression at a time. */
const MAX_PROCESSES = Math.max(1, Math.min(4, availableParallelism() - 1));

/** An expression that waits for a process or runs in one. */
interface Job {
  readonly call: EvaluatorCall;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

/** A process, the expression it runs, and the timer that ends it: too long at work, or idle. */
interface Lane {
  readonly child: ChildProcess;
  isReady: boolean;
  job: Job | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Runs expressions in processes of their own. JSONata is a whole language: a short expression can
 * loop forever, fill the memory or backtrack in a regular expression, and its own limits are only
 * read between two steps. A process can be ended at any point, so such an expression costs its own
 * run, never the event loop or the service. A worker thread is not enough: one large allocation
 * past its heap limit aborts the whole process (Node 26, seen on 2026-12-24).
 */
class ExpressionProcessesImpl {
  private readonly _lanes = new Set<Lane>();
  private readonly _waiting: Job[] = [];

  /**
   * The value of an expression over `values`, which are copied to the process.
   * @throws {ExpressionFailedError} When it fails on the values, or they cannot be copied.
   * @throws {ExpressionLimitError} When it passes the time, the memory or the size it may take.
   */
  run(call: EvaluatorCall): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this._waiting.push({ call, resolve, reject });
      this._next();
    });
  }

  /** Gives the waiting expressions to free processes, starting one while there may be more. */
  private _next(): void {
    while (this._waiting.length > 0) {
      const lane =
        [...this._lanes].find((l) => l.job === undefined) ??
        (this._lanes.size < MAX_PROCESSES ? this._open() : undefined);
      if (lane === undefined) {
        return;
      }
      lane.job = this._waiting.shift();
      clearTimeout(lane.timer);
      // Only an expression that runs keeps the service alive.
      lane.child.ref();
      lane.child.channel?.ref();
      if (lane.isReady) {
        this._post(lane);
      } else {
        lane.timer = setTimeout(() => {
          const reason = 'its process did not start';
          this._drop(lane, new ExpressionFailedError({ position: 0, reason }));
        }, MAX_START_MS);
      }
    }
  }

  private _open(): Lane {
    const url = import.meta.url;
    const child = fork(
      new URL(url.endsWith('.ts') ? './evaluator-main.ts' : './evaluator-main.js', url),
      {
        // Nothing of the service goes along: no variables, no flags, no output.
        env: {},
        execArgv: [`--max-old-space-size=${String(MAX_HEAP_MB)}`],
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    );
    const lane: Lane = { child, isReady: false, job: undefined, timer: undefined };
    this._lanes.add(lane);
    child.on('message', (message) => {
      const answer = message as EvaluatorAnswer;
      if ('ready' in answer) {
        lane.isReady = true;
        this._post(lane);
      } else {
        this._settle(lane, answer);
      }
    });
    child.on('error', (e) => {
      this._drop(lane, ExpressionFailedError.from(e, { position: 0, reason: e.message }));
    });
    child.on('exit', (code, signal) => {
      // V8 aborts a process whose heap is full; the system kills one that took too much.
      const isMemory = signal === 'SIGABRT' || signal === 'SIGKILL' || signal === 'SIGTRAP';
      this._drop(
        lane,
        isMemory
          ? this._limit('memory')
          : new ExpressionFailedError({
              position: 0,
              reason: `its process ended (${String(signal ?? code)})`,
            }),
      );
    });
    return lane;
  }

  /** Sends its expression to a process; its time runs from here, not from the start of the process. */
  private _post(lane: Lane): void {
    const { job } = lane;
    clearTimeout(lane.timer);
    if (job === undefined) {
      return;
    }
    try {
      lane.child.send(job.call);
    } catch (e) {
      // A value that cannot be copied to a process, such as a function.
      const reason = e instanceof Error ? e.message : 'its values cannot be copied';
      this._free(lane);
      job.reject(new ExpressionFailedError({ position: 0, reason }));
      this._next();
      return;
    }
    lane.timer = setTimeout(() => {
      this._drop(lane, this._limit('time'));
    }, MAX_RUN_MS);
  }

  private _settle(lane: Lane, answer: Exclude<EvaluatorAnswer, { ready: true }>): void {
    const { job } = lane;
    this._free(lane);
    if ('failure' in answer) {
      job?.reject(this._failed(answer.failure));
    } else if (answer.json.length > MAX_JSON_LENGTH) {
      job?.reject(this._limit('size'));
    } else {
      job?.resolve(JSON.parse(answer.json));
    }
    this._next();
  }

  /** Ends a process and fails its expression; the next one starts another process. */
  private _drop(lane: Lane, error?: unknown): void {
    if (!this._lanes.delete(lane)) {
      return;
    }
    const { job } = lane;
    clearTimeout(lane.timer);
    lane.job = undefined;
    lane.child.kill('SIGKILL');
    job?.reject(error);
    this._next();
  }

  private _free(lane: Lane): void {
    clearTimeout(lane.timer);
    lane.job = undefined;
    lane.child.unref();
    lane.child.channel?.unref();
    lane.timer = setTimeout(() => {
      this._drop(lane);
    }, IDLE_MS);
    lane.timer.unref();
  }

  private _failed(failure: JsonataFailure): ExpressionFailedError {
    return new ExpressionFailedError({
      position: failure.position ?? 0,
      reason: failure.message ?? 'unknown',
      ...(failure.code === undefined ? {} : { jsonata: failure.code }),
    });
  }

  private _limit(limit: 'time' | 'memory' | 'size'): ExpressionLimitError {
    return new ExpressionLimitError({ limit });
  }
}

/** The processes the expressions run in. */
export const expressionProcesses = new ExpressionProcessesImpl();
