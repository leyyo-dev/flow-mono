/** An expression for a process of `expressionProcesses` to evaluate. */
export interface EvaluatorCall {
  readonly expression: string;
  readonly values: unknown;
}

/** An error of JSONata: its code, its position in the expression, its message. */
export interface JsonataFailure {
  readonly code?: string;
  readonly position?: number;
  readonly message?: string;
}

/** What the process answers: `ready` once, then the JSON of each value, or why there is none. */
export type EvaluatorAnswer =
  { readonly ready: true } | { readonly json: string } | { readonly failure: JsonataFailure };
