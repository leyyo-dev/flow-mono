// leyyo-define:literal
const ITEMS = ['trigger', 'action', 'transform', 'logic'] as const;
/**
 * What a connector is: a `trigger` starts runs and keeps listening (`listen`), an `action` does
 * something outside the run, a `transform` changes values, `logic` decides the way (the built-in
 * nodes).
 */
export type ConnectorKind = (typeof ITEMS)[number];
/** Every value of `ConnectorKind`. */
export const ConnectorKindItems: readonly [ConnectorKind, ...ConnectorKind[]] = ITEMS;
