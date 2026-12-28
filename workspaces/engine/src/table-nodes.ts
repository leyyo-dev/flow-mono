import { DeveloperError } from '@leyyo/core';
import { conditions } from './conditions.ts';
import { flowConnectors } from './flow-connectors.ts';
import { FQN } from './leyyo/namespace.ts';
import { flowTableStores } from './flow-stores.ts';
import type { ConnectorContext, ConnectorResult } from './types.ts';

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
  /** A name of its own, told by `explainAs`; it stays when rows are added or moved. */
  readonly id?: string;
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
  /** The output field that tells which rows held (`TableDecision`); none without it. */
  readonly explainAs?: string;
}

/** Why a decision table answered what it did; no value of a column, as it may be personal. */
interface TableDecision {
  /** The table by its name and version; missing for one in the node, which the flow's version has. */
  readonly table?: string;
  readonly hitPolicy: string;
  /** The rows the answer comes from, in the order of the table; empty when none held. */
  readonly rows: readonly { readonly index: number; readonly id?: string }[];
}

const POLICIES = ['first', 'unique', 'all'];
/** A name a reference can read: `{{discount.decision.rows}}`. */
const FIELD = /^[A-Za-z_]\w*$/;

/**
 * The built-in transform nodes that choose a value by a table (`docs/design.md` 4.5): `Lookup`
 * (a key to a value, with a default) and `DecisionTable` (rows of conditions to outputs). A
 * table lives in the node or is kept by name (`velo.tax.Rates@2`) in the table store.
 */
class TableNodes {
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
    const hits = [...table.rows.entries()].filter(([, row]) =>
      Object.entries(row.when).every(
        ([column, cell]) =>
          cell === '-' ||
          conditions.holds({ value: values.get(column), op: cell.op, values: cell.values ?? [] }),
      ),
    );
    const hitPolicy = table.hitPolicy ?? 'first';
    if (hitPolicy === 'unique' && hits.length > 1) {
      const rows = hits.map(([index]) => index).join(', ');
      const ids = hits.flatMap(([, row]) => (row.id === undefined ? [] : [row.id]));
      throw new DeveloperError(
        'leyyo.flow.engine.ambiguous-table',
        `A unique decision table matched the rows ${rows}`,
        {
          rows,
          ...(ids.length === 0 ? {} : { ids: ids.join(', ') }),
          ...(typeof input.table === 'string' ? { table: input.table } : {}),
        },
      );
    }
    const used = hitPolicy === 'all' ? hits : hits.slice(0, 1);
    const decision: TableDecision = {
      ...(typeof input.table === 'string' ? { table: input.table } : {}),
      hitPolicy,
      rows: used.map(([index, row]) => ({
        index,
        ...(row.id === undefined ? {} : { id: row.id }),
      })),
    };
    const [first] = used;
    if (first === undefined) {
      return { port: 'no-match', output: this._explained({}, input.explainAs, decision) };
    }
    const output = hitPolicy === 'all' ? { results: used.map(([, r]) => r.then) } : first[1].then;
    return { output: this._explained(output, input.explainAs, decision) };
  }

  /** The output with the decision under `field`; the output as it is without one. */
  private _explained(
    output: Readonly<Record<string, unknown>>,
    field: string | undefined,
    decision: TableDecision,
  ): Readonly<Record<string, unknown>> {
    if (field === undefined) {
      return output;
    }
    if (Object.hasOwn(output, field)) {
      // A table kept by name is read only now; one in the node was refused by the check.
      throw new DeveloperError(
        'leyyo.flow.engine.explain-field-taken',
        `The decision table answers a field ${field} of its own`,
        { field, fix: 'Give explainAs a name no row of the table answers.' },
      );
    }
    return { ...output, [field]: decision };
  }

  /** A table given in the node, or kept by name. */
  private async _tableOf<T>(table: T | string | undefined): Promise<T> {
    if (typeof table !== 'string') {
      if (table === undefined) {
        throw new DeveloperError('leyyo.flow.engine.missing-table', 'The node has no table', {});
      }
      return table;
    }
    const found = await flowTableStores.get().find(table);
    if (found === undefined) {
      throw new DeveloperError('leyyo.flow.engine.unknown-table', `No table is kept as ${table}`, {
        table,
      });
    }
    return found as T;
  }

  /** Columns with names, a known hit policy, sound rows and a free field to explain it in. */
  private _checkDecision(inputs: Readonly<Record<string, unknown>>): string | undefined {
    const columns: unknown = inputs['columns'];
    if (!Array.isArray(columns) || columns.length === 0) {
      return 'has no columns';
    }
    const { explainAs, table } = inputs;
    if (explainAs !== undefined && !(typeof explainAs === 'string' && FIELD.test(explainAs))) {
      return 'has an explainAs that is not a field name (letters, digits and _)';
    }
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
    return (
      this._checkRows(rows ?? [], names) ??
      this._checkExplained(
        { ...(hitPolicy === undefined ? {} : { hitPolicy }), rows: rows ?? [] },
        explainAs,
      )
    );
  }

  /** Row ids that name one row each, and an explained field no row answers itself. */
  private _checkExplained(table: DecisionTable, field: string | undefined): string | undefined {
    const ids = table.rows.flatMap((r) => (r.id === undefined ? [] : [r.id]));
    const twice = ids.find((id, index) => ids.indexOf(id) !== index);
    if (twice !== undefined) {
      return `has two rows with the id ${twice}`;
    }
    const isTaken =
      field !== undefined &&
      (table.hitPolicy === 'all'
        ? field === 'results'
        : table.rows.some((r) => Object.hasOwn(r.then, field)));
    return isTaken ? `explains itself as ${field}, a field it answers` : undefined;
  }

  /** Rows whose cells name columns and known operators. */
  private _checkRows(rows: readonly TableRow[], names: readonly string[]): string | undefined {
    for (const row of rows) {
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
const tableNodes = new TableNodes();
tableNodes.attach();
