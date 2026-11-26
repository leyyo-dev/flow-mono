// leyyo-define:literal
const ITEMS = ['open', 'done', 'expired', 'cancelled'] as const;
/**
 * Where a human task is: waiting for its people (`open`), answered (`done`), its deadline passed
 * (`expired`), or cancelled with it or its run (`cancelled`).
 */
export type TaskStatus = (typeof ITEMS)[number];
/** Every value of `TaskStatus`. */
export const TaskStatusItems: readonly [TaskStatus, ...TaskStatus[]] = ITEMS;
