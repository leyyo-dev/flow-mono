/** The limits of one run inside its sandbox. */
interface SandboxLimits {
  readonly timeoutMs: number;
  readonly memoryBytes: number;
}

/** A source for a worker of `codeWorkers` to run in a fresh sandbox; it answers a text. */
export interface SandboxCall {
  readonly source: string;
  readonly limits: SandboxLimits;
}

/** An error thrown inside a sandbox. */
export interface SandboxFailure {
  readonly name: string;
  readonly message: string;
}

/** What a worker answers: `ready` once, then the text of each source, or why there is none. */
export type SandboxAnswer =
  { readonly ready: true } | { readonly text: string } | { readonly failure: SandboxFailure };
