/** A condition on a value, with an operator of the leyyo rule `pag.2.5`. */
export interface Condition {
  /** The value to test; a reference (`{{node-2.status}}`) filled before the node runs. */
  readonly value: unknown;
  readonly op: string;
  readonly values?: readonly unknown[];
}

type Test = (value: unknown, values: readonly unknown[]) => boolean;

const compare = (value: unknown, other: unknown): number | undefined =>
  (typeof value === 'number' && typeof other === 'number') ||
  (typeof value === 'string' && typeof other === 'string')
    ? value < other
      ? -1
      : value > other
        ? 1
        : 0
    : undefined;

const text = (value: unknown, test: (s: string) => boolean): boolean =>
  typeof value === 'string' && test(value);

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** The operators without their `not-` forms, which are their opposites. */
const TESTS: Readonly<Record<string, Test>> = {
  eq: (v, [x]) => v === x,
  gt: (v, [x]) => (compare(v, x) ?? NaN) > 0,
  gte: (v, [x]) => (compare(v, x) ?? NaN) >= 0,
  lt: (v, [x]) => (compare(v, x) ?? NaN) < 0,
  lte: (v, [x]) => (compare(v, x) ?? NaN) <= 0,
  between: (v, [low, high]) => (compare(v, low) ?? NaN) >= 0 && (compare(v, high) ?? NaN) <= 0,
  in: (v, xs) => xs.includes(v),
  starts: (v, [x]) => text(v, (s) => typeof x === 'string' && s.startsWith(x)),
  ends: (v, [x]) => text(v, (s) => typeof x === 'string' && s.endsWith(x)),
  contains: (v, [x]) => text(v, (s) => typeof x === 'string' && s.includes(x)),
  null: (v) => v === null,
  undefined: (v) => v === undefined,
  true: (v) => v === true,
  false: (v) => v === false,
  'empty-array': (v) => Array.isArray(v) && v.length === 0,
  includes: (v, xs) => xs.every((x) => asArray(v).includes(x)),
  intersects: (v, xs) => xs.some((x) => asArray(v).includes(x)),
};

/** Tests the conditions of the logic nodes. */
class Conditions {
  /** Whether the operator is known: one of `TESTS` or its `not-` form. */
  isKnown(op: string): boolean {
    return Object.hasOwn(TESTS, op.startsWith('not-') ? op.slice(4) : op);
  }

  /** Whether the condition holds; an unknown operator never holds (the check refuses it before). */
  holds(condition: Condition): boolean {
    const isNot = condition.op.startsWith('not-');
    const test = TESTS[isNot ? condition.op.slice(4) : condition.op];
    if (test === undefined) {
      return false;
    }
    const result = test(condition.value, condition.values ?? []);
    return isNot ? !result : result;
  }
}

/** The one tester of the package; never exported from it. */
export const conditions = new Conditions();
