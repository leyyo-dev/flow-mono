import { DeveloperError } from '@leyyo/core';
import { flowConnectors, type ConnectorContext } from '@leyyo/flow-engine';
import jsonata from 'jsonata';
import { ExpressionFailedError } from './errors/expression-failed.error.ts';
import { FQN } from './namespace.ts';
import type { FlowExpressions } from './types.ts';

const MAX_LENGTH = 4000;
const MAX_CACHED = 500;

/** The input of an Expression node: the expression and the values it reads. */
interface ExpressionInput {
  readonly expression: string;
  readonly values?: unknown;
}

/** An error of JSONata: its code, its position in the expression, its message. */
interface JsonataFailure {
  readonly code?: string;
  readonly position?: number;
  readonly message?: string;
}

class FlowExpressionsImpl implements FlowExpressions {
  private readonly _compiled = new Map<string, jsonata.Expression>();

  async evaluate(expression: string, values: unknown = {}): Promise<unknown> {
    const compiled = this._compile(expression);
    try {
      const value: unknown = await compiled.evaluate(values);
      // JSONata marks its sequences with extra fields; JSON keeps the plain value.
      return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);
    } catch (e) {
      const failure = (typeof e === 'object' && e !== null ? e : {}) as JsonataFailure;
      throw new ExpressionFailedError({
        position: failure.position ?? 0,
        reason: failure.message ?? 'unknown',
        ...(failure.code === undefined ? {} : { jsonata: failure.code }),
      });
    }
  }

  check(expression: string): string | undefined {
    try {
      this._compile(expression);
      return undefined;
    } catch (e) {
      return e instanceof DeveloperError ? String(e.params['problem']) : 'does not compile';
    }
  }

  /** Attaches the `Expression` node. */
  attach(): void {
    flowConnectors.attach({
      fqn: FQN.of('Expression'),
      version: 1,
      kind: 'transform',
      sideEffects: false,
      literalInputs: ['expression'],
      check: (inputs) => {
        const { expression } = inputs;
        if (typeof expression !== 'string') {
          return 'has no expression';
        }
        const problem = this.check(expression);
        return problem === undefined ? undefined : `has an expression that ${problem}`;
      },
      look: { icon: 'function', label: { en: 'Expression' } },
      input: { type: 'object', required: ['expression'] },
      execute: async (ctx: ConnectorContext<ExpressionInput>) => ({
        output: { value: await this.evaluate(ctx.input.expression, ctx.input.values ?? {}) },
      }),
    });
  }

  /** The compiled expression, kept for the next calls (the oldest dropped past 500). */
  private _compile(expression: string): jsonata.Expression {
    const cached = this._compiled.get(expression);
    if (cached !== undefined) {
      return cached;
    }
    if (expression.length > MAX_LENGTH) {
      throw this._invalid(`is longer than ${String(MAX_LENGTH)} characters`);
    }
    let compiled: jsonata.Expression;
    try {
      compiled = jsonata(expression);
    } catch (e) {
      const failure = (typeof e === 'object' && e !== null ? e : {}) as JsonataFailure;
      throw this._invalid(
        `does not compile at ${String(failure.position ?? 0)}: ${failure.message ?? 'unknown'}`,
      );
    }
    if (this._compiled.size >= MAX_CACHED) {
      const oldest = this._compiled.keys().next().value;
      if (oldest !== undefined) {
        this._compiled.delete(oldest);
      }
    }
    this._compiled.set(expression, compiled);
    return compiled;
  }

  private _invalid(problem: string): DeveloperError {
    return new DeveloperError('leyyo.flow.expression.invalid', `The expression ${problem}`, {
      problem,
    });
  }
}

const flowExpressionsImpl = new FlowExpressionsImpl();
flowExpressionsImpl.attach();

/** Expressions on JSONata: `flowExpressions.evaluate('$sum(items.price)', order)`. */
export const flowExpressions: FlowExpressions = flowExpressionsImpl;
