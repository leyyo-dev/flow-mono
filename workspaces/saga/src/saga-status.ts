// leyyo-define:literal
const ITEMS = ['running', 'waiting', 'compensating', 'completed', 'compensated', 'failed'] as const;
/**
 * Where a run of a saga is: its steps run (`running`), a step waits for an event (`waiting`), or its completed steps are undone in
 * reverse order (`compensating`); it ended with every step done (`completed`), with every completed
 * step undone (`compensated`), or with a compensation that kept failing (`failed`, a person has to
 * look at it).
 */
export type SagaStatus = (typeof ITEMS)[number];
/** Every value of `SagaStatus`. */
export const SagaStatusItems: readonly [SagaStatus, ...SagaStatus[]] = ITEMS;
