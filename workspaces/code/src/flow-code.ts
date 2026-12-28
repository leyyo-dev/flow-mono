import { DeveloperError } from '@leyyo/core';
import { flowConnectors, type ConnectorContext } from '@leyyo/flow-engine';
import { codeWorkers } from './code-workers.ts';
import { FQN } from './leyyo/namespace.ts';
import type { CodeLimits, FlowCode } from './types.ts';

const TIMEOUT_MS = 100;
const MEMORY_BYTES = 16 * 1024 * 1024;
const MAX_LENGTH = 20_000;

/** The input of a Code node: the body of a function of `input`, and its input. */
interface CodeInput {
  readonly code: string;
  readonly input?: unknown;
}

class FlowCodeImpl implements FlowCode {
  readonly permission = 'leyyo.flow.code.write';
  private _limits: Required<CodeLimits> | undefined;

  get isEnabled(): boolean {
    return this._limits !== undefined;
  }

  enable(limits: CodeLimits = {}): void {
    const isFirst = this._limits === undefined;
    this._limits = {
      timeoutMs: limits.timeoutMs ?? TIMEOUT_MS,
      memoryBytes: limits.memoryBytes ?? MEMORY_BYTES,
    };
    if (isFirst) {
      this._attach();
    }
  }

  async run(code: string, input: unknown = null): Promise<unknown> {
    const limits = this._limits;
    if (limits === undefined) {
      throw new DeveloperError(
        'leyyo.flow.code.disabled',
        'The code of blueprints is off; flowCode.enable() switches it on',
        {},
      );
    }
    const source = `JSON.stringify((function (input) {\n${code}\n})(${JSON.stringify(input)}) ?? null) ?? 'null'`;
    return JSON.parse(await codeWorkers.run({ source, limits })) as unknown;
  }

  private _attach(): void {
    flowConnectors.attach({
      fqn: FQN.of('Code'),
      version: 1,
      kind: 'transform',
      sideEffects: false,
      literalInputs: ['code'],
      check: (inputs) => {
        const { code } = inputs;
        if (typeof code !== 'string' || code.trim() === '') {
          return 'has no code';
        }
        return code.length > MAX_LENGTH
          ? `has code longer than ${String(MAX_LENGTH)} characters`
          : undefined;
      },
      look: { icon: 'code', label: { en: 'Code' } },
      input: { type: 'object', required: ['code'] },
      execute: async (ctx: ConnectorContext<CodeInput>) => ({
        output: { value: await this.run(ctx.input.code, ctx.input.input ?? null) },
      }),
    });
  }
}

/** Code of blueprints, off by default: `flowCode.enable({ timeoutMs: 100 })`. */
export const flowCode: FlowCode = new FlowCodeImpl();
