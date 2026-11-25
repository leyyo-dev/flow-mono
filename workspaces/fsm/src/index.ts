import './guard.ts';

export { TransitionNotAllowedError } from './errors/transition-not-allowed.error.ts';
export { TransitionRefusedError } from './errors/transition-refused.error.ts';
export { stateMachines } from './state-machines.ts';
export type {
  DeepReadonly,
  MachineDefaults,
  MachineExtension,
  MachineFunctions,
  MachineJsonFunctions,
  MachineSpec,
  StateMachine,
  StateMachineJson,
  StateMachines,
  TransitionAction,
  TransitionContext,
  TransitionGuard,
  TransitionHook,
  TransitionInput,
  TransitionMatrix,
  TransitionResult,
  TransitionRule,
} from './types.ts';
