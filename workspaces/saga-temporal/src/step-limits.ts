// Plain numbers the workflow and its activities share; the workflow's sandbox imports them too.

/** How long a try past its limit is still waited for before it is given up. */
export const SETTLE_MS = 60_000;
/** How long a worker may be silent before Temporal gives its running try up. */
export const HEARTBEAT_TIMEOUT_MS = 30_000;
/** How often a running try says that its worker is alive. */
export const BEAT_MS = 5_000;
