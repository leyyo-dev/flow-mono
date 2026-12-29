# Changelog

## 2.0.21 (2026-12-29)

docs: no retry node, runs go through a queue, the servers the records tests run on

## 2.0.20 (2026-12-28)

a task may name a calendar and keeps the revision it opened with, in the isolation of its run (flow-413)

## 2.0.19 (2026-12-28)

texts of BlueprintStatus

## 2.0.18 (2026-12-28)

FlowRunCancelledError names a cancelled run (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.17 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.16 (2026-12-25)

raise the ranges of packages whose newer names are imported

## 2.0.15 (2026-12-25)

flow: runs, timers and compensations hold on lost leases, restarts and parallel workers

## 2.0.14 (2026-12-24)

flow-engine: a call that waited for a store that did not open fails with its error, and the next one opens it again (record-39)

## 2.0.13 (2026-12-24)

a runner started late states its drain budget; a call made while a late run store opens waits for it (record-39)

## 2.0.12 (2026-12-24)

a store attached after the start is opened as it is attached (record-39)

## 2.0.11 (2026-12-23)

loops over a changing set page by after (record-60)

## 2.0.10 (2026-12-23)

loops over a set that changes page by the order value and the keys seen, not by offset (record-60)

## 2.0.9 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.8 (2026-12-11)

flow-mono: raise the floors the publish asked for

## 2.0.7 (2026-12-11)

flow: one store registry per kind

## 2.0.6 (2026-12-07)

Docs: RECORD_TABLE_PREFIX, the new name of the record table prefix

## 2.0.5 (2026-12-07)

Move to @leyyo/record: record stores, drivers and RecordStoreHost replace the entity store names

## 2.0.4 (2026-12-07)

Keep lease heartbeats and the run inbox safe across stops
