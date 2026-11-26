// leyyo-define:literal
const ITEMS = [
  'opened',
  'claimed',
  'released',
  'delegated',
  'answered',
  'snoozed',
  'reminded',
  'escalated',
  'done',
  'expired',
  'cancelled',
] as const;
/** What happened to a task, as its log keeps it. */
export type TaskLogKind = (typeof ITEMS)[number];
/** Every value of `TaskLogKind`. */
export const TaskLogKindItems: readonly [TaskLogKind, ...TaskLogKind[]] = ITEMS;
