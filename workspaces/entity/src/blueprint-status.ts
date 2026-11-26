// leyyo-define:literal
const ITEMS = ['draft', 'published', 'archived'] as const;
/**
 * Where a version of a flow is in its life: `draft` (still changed), `published` (never changed
 * again, its triggers listen) or `archived` (no new runs; its running runs go on).
 */
export type BlueprintStatus = (typeof ITEMS)[number];
/** Every value of `BlueprintStatus`. */
export const BlueprintStatusItems: readonly [BlueprintStatus, ...BlueprintStatus[]] = ITEMS;
