// leyyo-define:literal
const ITEMS = ['positive', 'negative', 'neutral', 'warning', 'error'] as const;
/**
 * What leaving a node by a port means, like a log level: `positive` (approve), `negative`
 * (reject), `neutral` (`default`, delegate), `warning` (`timeout`), `error` (`error`). An editor
 * colours a port by its kind.
 */
export type PortKind = (typeof ITEMS)[number];
/** Every value of `PortKind`. */
export const PortKindItems: readonly [PortKind, ...PortKind[]] = ITEMS;
