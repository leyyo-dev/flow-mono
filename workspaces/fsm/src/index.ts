import './guard.ts';

export { EventNotAllowedError } from './errors/event-not-allowed.error.ts';
export { TransitionNotAllowedError } from './errors/transition-not-allowed.error.ts';
export { TransitionRefusedError } from './errors/transition-refused.error.ts';
export { stateMachines } from './state-machines.ts';
export type {
  DeepReadonly,
  DueTimeout,
  EventInput,
  EventMoves,
  MachineDefaults,
  MachineExtension,
  MachineFunctions,
  MachineJsonFunctions,
  MachineSpec,
  MachineTimeouts,
  StateMachine,
  StateMachineJson,
  StateMachines,
  StateTimeout,
  TimeoutResult,
  TransitionAction,
  TransitionContext,
  TransitionGuard,
  TransitionHook,
  TransitionInput,
  TransitionMatrix,
  TransitionResult,
  TransitionRule,
} from './types.ts';
