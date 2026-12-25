// Plain shapes the workflow and the process share; the workflow's sandbox imports only types here.

/** A step as the workflow runs it: what Temporal needs, never the functions of the step. */
export interface PlannedStep {
  readonly name: string;
  /** `run` sends a command (an activity); `wait` waits for an event signal. */
  readonly kind: 'run' | 'wait';
  readonly hasCompensate: boolean;
  /** The event a waiting step waits for. */
  readonly event?: string;
  /** How long one try (`run`) or the wait (`wait`) may take. */
  readonly timeoutMs?: number;
  readonly retry: { readonly times: number; readonly delayMs: number; readonly maxDelayMs: number };
  /** Whether the run waits for the reply of the step's queued command (`awaitReply`). */
  readonly awaitsReply?: boolean;
  /** How long it waits for that reply. */
  readonly replyTimeoutMs?: number;
}

/** What the workflow of a saga starts with. */
export interface SagaInput {
  readonly saga: string;
  readonly data: unknown;
  readonly steps: readonly PlannedStep[];
  /** How long the whole run may take. */
  readonly timeoutMs?: number;
  /** Whether the waits are kept in the search attribute `LeyyoSagaWait` (`temporalSagas.prepare`). */
  readonly isSearchable?: boolean;
  /** The isolation values (the tenant) of the call that started the run; missing for none. */
  readonly isolation?: Readonly<Record<string, string>>;
}

/** An error as a run keeps it: the FQN of its class, its message, the step. */
export interface TemporalSagaError {
  readonly step?: string;
  readonly name: string;
  readonly message: string;
}

/** Where a run of a saga on Temporal is. */
export type TemporalSagaStatus =
  'running' | 'waiting' | 'compensating' | 'completed' | 'compensated' | 'failed';

/** A run as the workflow answers it, while it runs (`find`) and when it ended (`result`). */
export interface TemporalSagaRun {
  readonly id: string;
  readonly saga: string;
  readonly status: TemporalSagaStatus;
  /** What the completed steps returned, by step name. */
  readonly results: Readonly<Record<string, unknown>>;
  /** The step that failed and started the compensation. */
  readonly error?: TemporalSagaError;
  /** The compensation that kept failing (`failed`). */
  readonly compensationError?: TemporalSagaError;
  /** The event a waiting run waits for, and its key. */
  readonly waiting?: { readonly event: string; readonly key: string };
  /** When it started and ended (ISO 8601, UTC). */
  readonly startedAt: string;
  readonly finishedAt?: string;
  /** When a person closed a failed run as handled, and their note. */
  readonly closedAt?: string;
  readonly closeNote?: string;
}

/** The call of a step's activity. */
export interface StepCall {
  readonly saga: string;
  readonly step: string;
  readonly runId: string;
  readonly data: unknown;
  readonly results: Readonly<Record<string, unknown>>;
  /** How long one try may take; no limit when missing. */
  readonly timeoutMs?: number;
  /** What was left of the saga's `timeoutMs` when the step was scheduled. */
  readonly leftMs?: number;
  /** The isolation values the call runs in; see `SagaInput`. */
  readonly isolation?: Readonly<Record<string, string>>;
}
