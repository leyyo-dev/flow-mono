// leyyo-define:literal
const ITEMS = ['draft', 'published', 'archived'] as const;
/**
 * Where a version of a flow is in its life: `draft` (still changed), `published` (never changed
 * again, its triggers listen) or `archived` (its triggers stop, so no run starts by itself; its
 * running runs go on, and a run started by hand still runs it).
 */
export type BlueprintStatus = (typeof ITEMS)[number];
/** Every value of `BlueprintStatus`. */
export const BlueprintStatusItems: readonly [BlueprintStatus, ...BlueprintStatus[]] = ITEMS;
