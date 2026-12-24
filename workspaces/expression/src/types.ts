/**
 * Expressions on JSONata, evaluated over a copy of the values they are given, in a process
 * of its own with a limit of time and memory.
 */
export interface FlowExpressions {
  /**
   * The value of the expression over `values` (`$` in the expression, its fields by name).
   * @throws {DeveloperError} `leyyo.flow.expression.invalid` for an expression that does not
   * compile or is longer than 4000 characters.
   * @throws {ExpressionFailedError} when it fails on the values, or a value cannot be copied to a
   * process (a function).
   * @throws {ExpressionLimitError} when it runs longer than 2 seconds, takes more than 64 MB, or
   * its value is longer than 5 million characters as JSON.
   */
  evaluate(expression: string, values?: unknown): Promise<unknown>;
  /** The problem of an expression (its syntax, its length), or `undefined`. */
  check(expression: string): string | undefined;
}
