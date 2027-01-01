# Changelog

## 0.1.40 (2027-01-02)

The setups of blueprints, tasks and named tables make their repositories as they attach, so the start and entity.schema make the collections; a second place for the same records is refused

## 0.1.39 (2027-01-01)

The collections of the flows and the sagas start with leyyo_

## 0.1.38 (2026-12-31)

The outbox of the repositories is leyyo_broker_outbox

## 0.1.37 (2026-12-28)

a task may name a calendar and keeps the revision it opened with, in the isolation of its run (flow-413)

## 0.1.36 (2026-12-28)

texts of BlueprintStatus

## 0.1.35 (2026-12-28)

FlowRunCancelledError names a cancelled run (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.34 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.33 (2026-12-25)

flow: runs, timers and compensations hold on lost leases, restarts and parallel workers

## 0.1.32 (2026-12-23)

loops over a set that changes page by keyset: reindex, updateMany, ACL moves, the mirror copy, the key list; page tokens are total across isolations (record-60)

## 0.1.31 (2026-12-23)

loops over a set that changes page by the order value and the keys seen, not by offset (record-60)

## 0.1.30 (2026-12-23)

tests find outbox events by content, not by position among ties; lock: the new record stores

## 0.1.29 (2026-12-15)

Run and saga isolation from entityContext.isolationValues() (entity-713)

## 0.1.28 (2026-12-14)

Entity machines give the stored record, its system fields typed (flow-216)

## 0.1.27 (2026-12-11)

flow-mono: raise the floors the publish asked for

## 0.1.26 (2026-12-11)

flow: one store registry per kind

## 0.1.25 (2026-12-10)

flow: a plain stop waits without a limit, FlowRecoveryStoppedError; fsm writes x-leyyo

## 0.1.24 (2026-12-07)

Move to @leyyo/record: record stores, drivers and RecordStoreHost replace the entity store names

## 0.1.23 (2026-12-07)

Keep lease heartbeats and the run inbox safe across stops
