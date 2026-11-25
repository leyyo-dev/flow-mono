// The literals of the package get their FQNs here (the literal files hold only their lists).
import { defineLiteral } from '@leyyo/core';
import { ConnectorKindItems } from './connector-kind.ts';
import { FQN } from './namespace.ts';
import { PortKindItems } from './port-kind.ts';
import { RunStatusItems } from './run-status.ts';

defineLiteral(ConnectorKindItems, FQN.of('ConnectorKind'));
defineLiteral(PortKindItems, FQN.of('PortKind'));
defineLiteral(RunStatusItems, FQN.of('RunStatus'));
