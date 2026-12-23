import { FlowBlueprintsMemoryConfig } from './config/flow-blueprints-memory.config.ts';
import { FlowRunsMemoryConfig } from './config/flow-runs-memory.config.ts';
import { FlowTablesMemoryConfig } from './config/flow-tables-memory.config.ts';
import { FlowTasksMemoryConfig } from './config/flow-tasks-memory.config.ts';
import { FlowStoreRegistryImpl, type FlowStoreRegistry } from './flow-store-registry.ts';
import { memoryBlueprintStore, memoryRunStore } from './memory-run-store.ts';
import { memoryTableStore, type MemoryTableStore } from './memory-table-store.ts';
import { memoryTaskStore } from './memory-task-store.ts';
import { runStoreOpening } from './run-store-opening.ts';
import type { BlueprintStore, RunStore } from './run-types.ts';
import type { TaskStore } from './task-types.ts';
import type { TableStore } from './types.ts';

/**
 * The run stores of the engine by name; the engine runs on `main`:
 * `FlowRunRecords.create().configure({ store: 'main' }).attach()` of `@leyyo/flow-records`.
 */
export const flowRunStores: FlowStoreRegistry<RunStore> = new FlowStoreRegistryImpl({
  kind: 'runs',
  what: 'the runs of flows',
  memory: memoryRunStore,
  config: FlowRunsMemoryConfig,
  reasonKey: 'FLOW_RUNS_MEMORY_REASON',
  setup:
    "FlowRunRecords.create('{name}').configure({ store: 'main' }).attach() of @leyyo/flow-records",
  // The host opens a `main` attached after its hook (record-39).
  onAttach: (store) => {
    runStoreOpening.watch.added(store);
  },
  onReset: () => {
    runStoreOpening.watch.unwatch();
  },
});

/**
 * The blueprint stores of the engine by name; the engine keeps its blueprints in `main`:
 * `FlowBlueprintEntity.create().configure({ store: 'main' }).attach()` of `@leyyo/flow-entity`.
 */
export const flowBlueprintStores: FlowStoreRegistry<BlueprintStore> = new FlowStoreRegistryImpl({
  kind: 'blueprints',
  what: 'the blueprints of flows',
  memory: memoryBlueprintStore,
  config: FlowBlueprintsMemoryConfig,
  reasonKey: 'FLOW_BLUEPRINTS_MEMORY_REASON',
  setup:
    "FlowBlueprintEntity.create('{name}').configure({ store: 'main' }).attach() of @leyyo/flow-entity",
});

/**
 * The stores of the human tasks by name; the tasks and the `Task` node run on `main`:
 * `FlowTaskEntity.create().configure({ store: 'main' }).attach()` of `@leyyo/flow-entity`.
 */
export const flowTaskStores: FlowStoreRegistry<TaskStore> = new FlowStoreRegistryImpl({
  kind: 'tasks',
  what: 'the human tasks of flows',
  memory: memoryTaskStore,
  config: FlowTasksMemoryConfig,
  reasonKey: 'FLOW_TASKS_MEMORY_REASON',
  setup:
    "FlowTaskEntity.create('{name}').configure({ store: 'main' }).attach() of @leyyo/flow-entity",
});

/**
 * The stores of the named tables of `Lookup` and `DecisionTable` by name; the nodes read `main`:
 * `FlowTableEntity.create().configure({ store: 'main' }).attach()` of `@leyyo/flow-entity`, or
 * `flowTableStores.attachMemory().save(ref, table)`.
 */
export const flowTableStores: FlowStoreRegistry<TableStore, MemoryTableStore> =
  new FlowStoreRegistryImpl({
    kind: 'tables',
    what: 'the named tables of flows',
    memory: memoryTableStore,
    config: FlowTablesMemoryConfig,
    reasonKey: 'FLOW_TABLES_MEMORY_REASON',
    setup:
      "FlowTableEntity.create('{name}').configure({ store: 'main' }).attach() of @leyyo/flow-entity",
  });
