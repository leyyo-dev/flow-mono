import { DeveloperError } from '@leyyo/core';
import { conditions } from './conditions.ts';
import { flowConnectors } from './flow-connectors.ts';
import { FQN } from './namespace.ts';
import type { ConnectorContext, ConnectorResult, TableStore } from './types.ts';

/** The input of a Lookup: the key, its table (in the node or by name), and a default. */
interface LookupInput {
  readonly key?: unknown;
  readonly table?: Readonly<Record<string, unknown>> | string;
  readonly default?: unknown;
}

/** A column of a decision table: the input value its cells test. */
interface TableColumn {
  readonly name: string;
  readonly value: unknown;
}

/** A cell: an operator and its values, or `-` for any value. */
type TableCell = { readonly op: string; readonly values?: readonly unknown[] } | '-';

/** A row: a cell per column, and the outputs when every cell holds. */
interface TableRow {
  readonly when: Readonly<Record<string, TableCell>>;
  readonly then: Readonly<Record<string, unknown>>;
}

/** A decision table, in the node or kept by name. */
interface DecisionTable {
  /** `first` (the first row that holds), `unique` (exactly one may hold) or `all` (every row). */
  readonly hitPolicy?: 'first' | 'unique' | 'all';
  readonly rows: readonly TableRow[];
}

/** The input of a DecisionTable. */
interface DecisionInput {
  readonly columns?: readonly TableColumn[];
  readonly table?: DecisionTable | string;
}

const POLICIES = ['first', 'unique', 'all'];

/**
 * The built-in transform nodes that choose a value by a table (`docs/design.md` 4.5): `Lookup`
 * (a key to a value, with a default) and `DecisionTable` (rows of conditions to outputs). A
 * table lives in the node or is kept by name (`velo.tax.Rates@2`) in the table store.
 */
class TableNodes {
  private _tables: TableStore = { find: () => Promise.resolve(undefined) };

  /** Where the named tables are kept; none until the application attaches one. */
  use(store: TableStore | undefined): void {
    this._tables = store ?? this._tables;
  }

  $testReset(): void {
    this._tables = { find: () => Promise.resolve(undefined) };
  }

  attach(): void {
    flowConnectors.attach({
      fqn: FQN.of('Lookup'),
      version: 1,
      kind: 'transform',
      sideEffects: false,
      ports: [{ name: 'missing', kind: 'warning' }],
      check: (inputs) => (inputs['table'] === undefined ? 'has no table' : undefined),
      look: { icon: 'table', label: { en: 'Lookup' } },
      input: { type: 'object', required: ['key', 'table'] },
      execute: (ctx: ConnectorContext<LookupInput>) => this._lookup(ctx.input),
    });
    flowConnectors.attach({
      fqn: FQN.of('DecisionTable'),
      version: 1,
      kind: 'transform',
      sideEffects: false,
      ports: [{ name: 'no-match', kind: 'warning' }],
      check: (inputs) => this._checkDecision(inputs),
      look: { icon: 'grid', label: { en: 'Decision table' } },
      input: { type: 'object', required: ['columns', 'table'] },
      execute: (ctx: ConnectorContext<DecisionInput>) => this._decide(ctx.input),
    });
  }

  /** The value of the key, else the default, else the `missing` port. */
  private async _lookup(input: LookupInput): Promise<ConnectorResult<unknown>> {
    const table = await this._tableOf<Readonly<Record<string, unknown>>>(input.table);
    const key =
      typeof input.key === 'string' || typeof input.key === 'number'
        ? String(input.key)
        : undefined;
    if (key !== undefined && Object.hasOwn(table, key)) {
      return { output: { value: table[key] } };
    }
    return input.default === undefined
      ? { port: 'missing', output: { key: input.key ?? null } }
      : { output: { value: input.default } };
  }

  /** The outputs of the rows that hold, by the hit policy; `no-match` when none does. */
  private async _decide(input: DecisionInput): Promise<ConnectorResult<unknown>> {
    const table = await this._tableOf<DecisionTable>(input.table);
    const values = new Map((input.columns ?? []).map((c) => [c.name, c.value]));
    const hits = table.rows.filter((row) =>
      Object.entries(row.when).every(
        ([column, cell]) =>
          cell === '-' ||
          conditions.holds({ value: values.get(column), op: cell.op, values: cell.values ?? [] }),
      ),
    );
    const policy = table.hitPolicy ?? 'first';
    if (hits.length === 0) {
      return { port: 'no-match', output: {} };
    }
    if (policy === 'unique' && hits.length > 1) {
      const rows = hits.map((h) => table.rows.indexOf(h)).join(', ');
      throw new DeveloperError(
        'leyyo.flow.engine.ambiguous-table',
        `A unique decision table matched the rows ${rows}`,
        { rows },
      );
    }
    return policy === 'all'
      ? { output: { results: hits.map((h) => h.then) } }
      : { output: hits[0]?.then ?? {} };
  }

  /** A table given in the node, or kept by name. */
  private async _tableOf<T>(table: T | string | undefined): Promise<T> {
    if (typeof table !== 'string') {
      if (table === undefined) {
        throw new DeveloperError('leyyo.flow.engine.missing-table', 'The node has no table', {});
      }
      return table;
    }
    const found = await this._tables.find(table);
    if (found === undefined) {
      throw new DeveloperError('leyyo.flow.engine.unknown-table', `No table is kept as ${table}`, {
        table,
      });
    }
    return found as T;
  }

  /** Columns with names, a known hit policy, rows whose cells name columns and known operators. */
  private _checkDecision(inputs: Readonly<Record<string, unknown>>): string | undefined {
    const columns: unknown = inputs['columns'];
    if (!Array.isArray(columns) || columns.length === 0) {
      return 'has no columns';
    }
    const table = inputs['table'];
    if (typeof table === 'string') {
      return undefined;
    }
    if (typeof table !== 'object' || table === null) {
      return 'has no table';
    }
    const { hitPolicy, rows } = table as Partial<DecisionTable>;
    if (hitPolicy !== undefined && !POLICIES.includes(hitPolicy)) {
      return `has the hit policy ${hitPolicy}; first, unique or all`;
    }
    const names = (columns as readonly TableColumn[]).map((c) => c.name);
    for (const row of rows ?? []) {
      for (const [column, cell] of Object.entries(row.when)) {
        if (!names.includes(column)) {
          return `has a row on the column ${column}, which it does not have`;
        }
        if (cell !== '-' && !conditions.isKnown(cell.op)) {
          return `has a row with the operator ${cell.op}`;
        }
      }
    }
    return undefined;
  }
}

/**
 * The table nodes.
 * @internal
 */
export const tableNodes = new TableNodes();
tableNodes.attach();
