import { parentPort } from 'node:worker_threads';
import { getQuickJS } from 'quickjs-emscripten';
import type { SandboxAnswer, SandboxCall, SandboxFailure } from './messages.ts';

// The entry of a worker thread of `codeWorkers`: runs one source after another, each in a sandbox
// of its own. It loads QuickJS only, never the application.

const STACK_BYTES = 512 * 1024;

const quickjs = await getQuickJS();

const run = ({ source, limits }: SandboxCall): SandboxAnswer => {
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(STACK_BYTES);
  const deadline = Date.now() + limits.timeoutMs;
  runtime.setInterruptHandler(() => Date.now() > deadline);
  const vm = runtime.newContext();
  try {
    const result = vm.evalCode(source);
    if (result.error !== undefined) {
      const inner = vm.dump(result.error) as Partial<SandboxFailure> | null | undefined;
      result.error.dispose();
      return { failure: { name: inner?.name ?? 'Error', message: inner?.message ?? '' } };
    }
    const text = vm.getString(result.value);
    result.value.dispose();
    return { text };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
};

const answer = (message: SandboxAnswer): void => {
  parentPort?.postMessage(message);
};

parentPort?.on('message', (call: SandboxCall) => {
  answer(run(call));
});
answer({ ready: true });
