import jsonata from 'jsonata';
import type { JsonataFailure, EvaluatorAnswer, EvaluatorCall } from './messages.ts';

// The entry of a process of `expressionProcesses`: evaluates one expression after another. It
// loads JSONata only, never the application: an expression that runs away is ended with it.

const MAX_CACHED = 500;
/**
 * The service ends an expression that runs too long. This limit of JSONata, a little longer, is
 * for a service that was killed meanwhile: its process would else go on alone.
 */
const ORPHAN_MS = 5_000;

const compiled = new Map<string, jsonata.Expression>();

const compile = (expression: string): jsonata.Expression => {
  const known = compiled.get(expression);
  if (known !== undefined) {
    return known;
  }
  const made = jsonata(expression, { timeout: ORPHAN_MS });
  if (compiled.size >= MAX_CACHED) {
    const oldest = compiled.keys().next();
    if (oldest.done !== true) {
      compiled.delete(oldest.value);
    }
  }
  compiled.set(expression, made);
  return made;
};

const answer = (message: EvaluatorAnswer): void => {
  process.send?.(message);
};

const evaluate = async ({ expression, values }: EvaluatorCall): Promise<void> => {
  try {
    const value: unknown = await compile(expression).evaluate(values);
    // JSONata marks its sequences with extra fields; JSON keeps the plain value. A missing value
    // and a function have no JSON: they answer null.
    const isJson = value !== undefined && typeof value !== 'function';
    answer({ json: isJson ? JSON.stringify(value) : 'null' });
  } catch (e) {
    const failure = (typeof e === 'object' && e !== null ? e : {}) as JsonataFailure;
    answer({
      failure: {
        ...(typeof failure.code === 'string' ? { code: failure.code } : {}),
        ...(typeof failure.position === 'number' ? { position: failure.position } : {}),
        ...(typeof failure.message === 'string' ? { message: failure.message } : {}),
      },
    });
  }
};

process.on('message', (call: EvaluatorCall) => {
  void evaluate(call);
});
answer({ ready: true });
