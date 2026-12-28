import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The recovery of flow runs stopped (`FlowHost.stop`, the drain) while a round ran: the `signal`
 * of the running recovery is aborted with it, so a takeover in progress can end early (503).
 */
@ErrorDef(FQN, { message: 'The recovery of flow runs stopped' })
export class FlowRecoveryStoppedError extends ServiceUnavailableError {}
