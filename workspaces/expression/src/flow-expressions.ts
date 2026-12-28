import { DeveloperError } from '@leyyo/core';
import { flowConnectors, type ConnectorContext } from '@leyyo/flow-engine';
import jsonata from 'jsonata';
import { expressionProcesses } from './expression-processes.ts';
import type { JsonataFailure } from './messages.ts';
import { FQN } from './leyyo/namespace.ts';
import type { FlowExpressions } from './types.ts';

const MAX_LENGTH = 4000;
const MAX_CACHED = 500;

/** The input of an Expression node: the expression and the values it reads. */
interface ExpressionInput {
  readonly expression: string;
  readonly values?: unknown;
}

class FlowExpressionsImpl implements FlowExpressions {
  /** The expressions known to compile. */
  private readonly _compiled = new Set<string>();

  async evaluate(expression: string, values: unknown = {}): Promise<unknown> {
    // Checked here, so a mistake of the developer never reaches a process.
    this._compile(expression);
    return expressionProcesses.run({ expression, values });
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

  /** Checks that an expression compiles, once (the oldest forgotten past 500). */
  private _compile(expression: string): void {
    if (this._compiled.has(expression)) {
      return;
    }
    if (expression.length > MAX_LENGTH) {
      throw this._invalid(`is longer than ${String(MAX_LENGTH)} characters`);
    }
    try {
      jsonata(expression);
    } catch (e) {
      const failure = (typeof e === 'object' && e !== null ? e : {}) as JsonataFailure;
      throw this._invalid(
        `does not compile at ${String(failure.position ?? 0)}: ${failure.message ?? 'unknown'}`,
      );
    }
    if (this._compiled.size >= MAX_CACHED) {
      const oldest = this._compiled.values().next().value;
      if (oldest !== undefined) {
        this._compiled.delete(oldest);
      }
    }
    this._compiled.add(expression);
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
