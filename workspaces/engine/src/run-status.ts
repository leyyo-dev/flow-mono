// leyyo-define:literal
const ITEMS = ['running', 'waiting', 'completed', 'failed', 'cancelled'] as const;
/**
 * Where a run of a flow is: its steps run (`running`), every step left waits for a time or a signal
 * (`waiting`), it ended with no step left (`completed`), or a step failed with no `error` edge to
 * take (`failed`), or it was stopped from outside (`cancelled`).
 */
export type RunStatus = (typeof ITEMS)[number];
/** Every value of `RunStatus`. */
export const RunStatusItems: readonly [RunStatus, ...RunStatus[]] = ITEMS;
