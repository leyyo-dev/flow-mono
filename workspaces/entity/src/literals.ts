// The literals of the package get their FQNs here (the literal files hold only their lists).
import { defineLiteral } from '@leyyo/core';
import { BlueprintStatusItems } from './blueprint-status.ts';
import { FQN } from './leyyo/namespace.ts';

defineLiteral(BlueprintStatusItems, FQN.of('BlueprintStatus'));
