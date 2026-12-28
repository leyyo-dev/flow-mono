// The literals of the package get their FQNs here (the literal files hold only their lists).
import { defineLiteral } from '@leyyo/core';
import { ConnectorKindItems } from './connector-kind.ts';
import { FQN } from './leyyo/namespace.ts';
import { PortKindItems } from './port-kind.ts';
import { RunStatusItems } from './run-status.ts';
import { TaskLogKindItems } from './task-log-kind.ts';
import { TaskStatusItems } from './task-status.ts';

defineLiteral(ConnectorKindItems, FQN.of('ConnectorKind'));
defineLiteral(PortKindItems, FQN.of('PortKind'));
defineLiteral(RunStatusItems, FQN.of('RunStatus'));
defineLiteral(TaskStatusItems, FQN.of('TaskStatus'));
defineLiteral(TaskLogKindItems, FQN.of('TaskLogKind'));
