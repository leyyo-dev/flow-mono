import { DeveloperError } from '@leyyo/core';
import { flowConnectors, type ConnectorContext } from '@leyyo/flow-engine';
import { getQuickJS, type QuickJSContext, type QuickJSHandle } from 'quickjs-emscripten';
import { CodeFailedError } from './errors/code-failed.error.ts';
import { CodeLimitError } from './errors/code-limit.error.ts';
import { FQN } from './namespace.ts';
import type { CodeLimits, FlowCode } from './types.ts';

const TIMEOUT_MS = 100;
const MEMORY_BYTES = 16 * 1024 * 1024;
const STACK_BYTES = 512 * 1024;
const MAX_LENGTH = 20_000;

/** The input of a Code node: the body of a function of `input`, and its input. */
interface CodeInput {
  readonly code: string;
  readonly input?: unknown;
}

/** What QuickJS says of an error thrown inside. */
interface InnerError {
  readonly name?: string;
  readonly message?: string;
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
    const quickjs = await getQuickJS();
    const runtime = quickjs.newRuntime();
    runtime.setMemoryLimit(limits.memoryBytes);
    runtime.setMaxStackSize(STACK_BYTES);
    const deadline = Date.now() + limits.timeoutMs;
    runtime.setInterruptHandler(() => Date.now() > deadline);
    const vm = runtime.newContext();
    try {
      const result = vm.evalCode(
        `JSON.stringify((function (input) {\n${code}\n})(${JSON.stringify(input)}) ?? null) ?? 'null'`,
      );
      if (result.error !== undefined) {
        throw this._errorOf(vm, result.error);
      }
      const text = vm.getString(result.value);
      result.value.dispose();
      return JSON.parse(text) as unknown;
    } finally {
      vm.dispose();
      runtime.dispose();
    }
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

  /** The error of the host for an error inside: a limit that stopped it, or the code's own. */
  private _errorOf(vm: QuickJSContext, handle: QuickJSHandle): Error {
    const inner = vm.dump(handle) as InnerError;
    handle.dispose();
    const message = inner.message ?? '';
    const limit = message.includes('interrupted')
      ? 'time'
      : message.includes('out of memory')
        ? 'memory'
        : message.includes('stack overflow')
          ? 'stack'
          : undefined;
    return limit === undefined
      ? new CodeFailedError({ name: inner.name ?? 'Error', reason: message })
      : new CodeLimitError({ limit });
  }
}

/** Code of blueprints, off by default: `flowCode.enable({ timeoutMs: 100 })`. */
export const flowCode: FlowCode = new FlowCodeImpl();
