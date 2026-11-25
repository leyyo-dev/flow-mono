import { describe, expectTypeOf, test } from 'vitest';
import type { BlueprintJson, ConnectorDescriptorJson } from '@leyyo/flow-types';

describe('the JSON types', () => {
  test('[flow-t68] a blueprint and a connector descriptor are plain JSON shapes', () => {
    const blueprint = {
      fqn: 'velo.orders.ConfirmOrder',
      version: 1,
      nodes: [
        { id: 'node-1', connector: 'velo.notify.SendEmail@1', inputs: { to: 'a@mail.example' } },
      ],
      edges: [{ id: 'edge-1', source: 'node-1', sourcePort: 'default', target: 'node-2' }],
    } satisfies BlueprintJson;
    expectTypeOf(blueprint).toExtend<BlueprintJson>();
    expectTypeOf<ConnectorDescriptorJson['ports'][number]>().toHaveProperty('kind');
  });
});
