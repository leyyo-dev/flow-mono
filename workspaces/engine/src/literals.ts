// The literals of the package get their FQNs here (the literal files hold only their lists).
import { defineLiteral } from '@leyyo/core';
import { ConnectorKindItems } from './connector-kind.ts';
import { FQN } from './namespace.ts';
import { PortKindItems } from './port-kind.ts';

defineLiteral(ConnectorKindItems, FQN.of('ConnectorKind'));
defineLiteral(PortKindItems, FQN.of('PortKind'));
