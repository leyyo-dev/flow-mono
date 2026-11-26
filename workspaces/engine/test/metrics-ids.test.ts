import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { defineNamespace, metricFactory, type MetricLabels } from '@leyyo/core';
import { blueprintIds, flowConnectors, flowEngine, flowMetrics } from '@leyyo/flow-engine';
import type { BlueprintJson } from '@leyyo/flow-types';

const FQN = defineNamespace('velo.shop');
const counted: [string, MetricLabels][] = [];

beforeEach(() => {
  flowMetrics.$testReset();
  metricFactory.use({
    createCounter: (spec) => ({
      inc: (labels) => {
        counted.push([spec.name, labels]);
      },
    }),
    createHistogram: () => ({ observe: () => undefined }),
    createGauge: () => ({ inc: () => undefined, dec: () => undefined, set: () => undefined }),
  });
  flowConnectors.attach({
    fqn: FQN.of('Approve'),
    version: 1,
    kind: 'action',
    sideEffects: false,
    ports: [{ name: 'rejected', kind: 'negative' }],
    execute: ({ input }) => ({ port: (input as { ok: boolean }).ok ? 'default' : 'rejected' }),
  });
});

afterEach(() => {
  flowConnectors.$testReset();
  flowEngine.$testReset();
  metricFactory.$testReset();
  counted.length = 0;
});

describe('metrics and made ids', () => {
  test('[flow-t130] steps are counted by the kind of the port they left by, runs by how they ended', async () => {
    let blueprint: BlueprintJson = { fqn: 'velo.shop.Check', version: 1, nodes: [], edges: [] };
    blueprint = blueprintIds.addNode(blueprint, {
      connector: 'velo.shop.Approve@1',
      inputs: { ok: '{{$input.ok}}' },
    });
    await flowEngine.start(blueprint, { input: { ok: false } });
    assert.deepEqual(counted, [
      [
        'flow_steps_total',
        {
          flow: 'velo.shop.Check@1',
          connector: 'velo.shop.Approve@1',
          port: 'rejected',
          port_kind: 'negative',
        },
      ],
      ['flow_runs_total', { flow: 'velo.shop.Check@1', status: 'completed' }],
    ]);
  });

  test('[flow-t131] made ids count per kind, skip ids taken by hand and never come back', () => {
    let blueprint: BlueprintJson = { fqn: 'velo.shop.Ids', version: 1, nodes: [], edges: [] };
    blueprint = blueprintIds.addNode(blueprint, { connector: 'x@1', inputs: {} });
    blueprint = blueprintIds.addNode(blueprint, { id: 'node-2', connector: 'x@1', inputs: {} });
    blueprint = blueprintIds.addNode(blueprint, { connector: 'x@1', inputs: {} });
    assert.deepEqual(
      blueprint.nodes.map((n) => n.id),
      ['node-1', 'node-2', 'node-3'],
    );
    blueprint = { ...blueprint, nodes: blueprint.nodes.filter((n) => n.id !== 'node-3') };
    blueprint = blueprintIds.addNode(blueprint, { connector: 'x@1', inputs: {} });
    blueprint = blueprintIds.addEdge(blueprint, {
      source: 'node-1',
      sourcePort: 'default',
      target: 'node-2',
    });
    assert.deepEqual(
      [blueprint.nodes.at(-1)?.id, blueprint.edges[0]?.id, blueprint.counters],
      ['node-4', 'edge-1', { node: 4, edge: 1 }],
    );
  });
});
