import type { FlowTask, TaskActor } from './task-types.ts';

/** Why an actor may not answer a task, or `undefined` when they may. */
type Refusal = 'not-assigned' | 'requester';

/**
 * Who may answer a task: an assignee by user, role or group, not one who handed it off, not while
 * another one holds it, and never the requester. The inbox and the answers ask the same.
 */
class TaskRights {
  refusalOf(task: FlowTask, actor: TaskActor): Refusal | undefined {
    const { users = [], roles = [], groups = [] } = task.assignees;
    const isAssigned =
      users.includes(actor.user) ||
      roles.some((r) => actor.roles?.includes(r) === true) ||
      groups.some((g) => actor.groups?.includes(g) === true);
    const isHandedOff = task.handedOff?.includes(actor.user) === true;
    const isHeldElsewhere = task.claimedBy !== undefined && task.claimedBy !== actor.user;
    if (!isAssigned || isHandedOff || isHeldElsewhere) {
      return 'not-assigned';
    }
    return task.requester === actor.user ? 'requester' : undefined;
  }
}

/**
 * The one judge of the package.
 * @internal
 */
export const taskRights = new TaskRights();
