import { DeveloperError } from '@leyyo/core';
import type { JsonSchemaObject, LocalText, NodeJson } from '@leyyo/flow-types';
import { flowConnectors } from './flow-connectors.ts';
import { TASK_SIGNAL } from './flow-tasks.ts';
import { FQN } from './namespace.ts';
import { taskBook } from './task-book.ts';
import type { TaskAssignees } from './task-types.ts';
import type { ConnectorContext, ConnectorResult } from './types.ts';

/** The input of a Task node. */
interface TaskInput {
  readonly title?: LocalText;
  readonly form?: JsonSchemaObject;
  /** What each button asks for, by its port name. */
  readonly buttons?: Readonly<
    Record<string, { readonly required?: readonly string[]; readonly isConfirmed?: boolean }>
  >;
  readonly assignees: TaskAssignees;
  readonly quorum?: number;
  readonly decisive?: readonly string[];
  readonly dueMs?: number;
  readonly requester?: string;
}

/** The ports every task has besides its buttons. */
const FIXED = ['default', 'error', 'timeout', 'cancelled'];

/**
 * The built-in human task node: its buttons are the node's own ports (at least two), and it has
 * the fixed ports `timeout`, `cancelled` and `error`. Its step opens a task and waits for it.
 */
class TaskNode {
  attach(): void {
    flowConnectors.attach({
      fqn: FQN.of('Task'),
      version: 1,
      kind: 'logic',
      sideEffects: true,
      dynamicPorts: true,
      ports: [
        { name: 'timeout', kind: 'warning' },
        { name: 'cancelled', kind: 'neutral' },
      ],
      check: (inputs, node) => this._check(inputs, node),
      look: { icon: 'person', label: { en: 'Human task' } },
      input: { type: 'object', required: ['assignees'] },
      execute: (ctx: ConnectorContext<TaskInput>) => this._run(ctx),
    });
  }

  private async _run(ctx: ConnectorContext<TaskInput>): Promise<ConnectorResult<unknown>> {
    const { input, node } = ctx;
    if (node?.run === undefined) {
      throw new DeveloperError(
        'leyyo.flow.engine.task-outside-run',
        'A task runs only in a run',
        {},
      );
    }
    const now = new Date();
    const dueAt =
      input.dueMs === undefined ? undefined : new Date(now.getTime() + input.dueMs).toISOString();
    await taskBook.open({
      id: ctx.stepKey,
      run: node.run.id,
      node: node.id,
      flow: node.run.flow,
      status: 'open',
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.form === undefined ? {} : { form: input.form }),
      buttons: (node.ownPorts ?? []).map((p) => ({ ...p, ...input.buttons?.[p.name] })),
      assignees: input.assignees,
      quorum: input.quorum ?? 1,
      decisive: input.decisive ?? [],
      ...(input.requester === undefined ? {} : { requester: input.requester }),
      answers: [],
      createdAt: now.toISOString(),
      ...(dueAt === undefined ? {} : { dueAt }),
      revision: 1,
    });
    return {
      wait: {
        signal: { name: TASK_SIGNAL, key: ctx.stepKey },
        ...(input.dueMs === undefined ? {} : { delayMs: input.dueMs, onTime: 'timeout' }),
      },
    };
  }

  /** At least two buttons, none named like a fixed port, someone to answer, a sound quorum. */
  private _check(inputs: Readonly<Record<string, unknown>>, node: NodeJson): string | undefined {
    const buttons = (node.ports ?? []).map((p) => p.name);
    if (buttons.length < 2) {
      return 'has fewer than two buttons; a task with one is a notification, a connector';
    }
    const fixed = buttons.find((b) => FIXED.includes(b));
    if (fixed !== undefined) {
      return `has a button named ${fixed}, a fixed port of every task`;
    }
    const assignees = inputs['assignees'] as Record<string, unknown> | undefined;
    const hasAssignees = ['users', 'roles', 'groups'].some((k) => assignees?.[k] !== undefined);
    if (!hasAssignees) {
      return 'has no assignees (users, roles or groups)';
    }
    const { quorum } = inputs;
    if (
      quorum !== undefined &&
      !(typeof quorum === 'string' || (Number.isInteger(quorum) && (quorum as number) > 0))
    ) {
      return 'has a quorum that is not a whole number from 1';
    }
    const named = [
      ...((inputs['decisive'] as string[] | undefined) ?? []),
      ...Object.keys((inputs['buttons'] as object | undefined) ?? {}),
    ];
    const unknown = named.find((b) => !buttons.includes(b));
    return unknown === undefined
      ? undefined
      : `names the button ${unknown}, which it does not have`;
  }
}

new TaskNode().attach();
