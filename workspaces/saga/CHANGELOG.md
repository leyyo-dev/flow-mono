# Changelog

## 2.0.48 (2027-01-01)

The collections of the flows and the sagas start with leyyo_

## 2.0.47 (2026-12-31)

The outbox of the repositories is leyyo_broker_outbox

## 2.0.46 (2026-12-28)

a task may name a calendar and keeps the revision it opened with, in the isolation of its run (flow-413)

## 2.0.45 (2026-12-28)

texts of BlueprintStatus

## 2.0.44 (2026-12-28)

FlowRunCancelledError names a cancelled run (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.43 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.42 (2026-12-25)

flow: runs, timers and compensations hold on lost leases, restarts and parallel workers

## 2.0.41 (2026-12-23)

tests: the suite passes against the built packages (test:dist); internals read from the source only

## 2.0.40 (2026-12-23)

loops over a set that changes page by keyset: reindex, updateMany, ACL moves, the mirror copy, the key list; page tokens are total across isolations (record-60)

## 2.0.39 (2026-12-23)

loops over a set that changes page by the order value and the keys seen, not by offset (record-60)

## 2.0.38 (2026-12-15)

Run and saga isolation from entityContext.isolationValues() (entity-713)

## 2.0.37 (2026-12-11)

saga: the run store is attached with SagaRunEntity.create().configure({ store }).attach(), sagas.configure is gone (flow-270); the flow memory refusal leads with the one-line reason (common-1872)

## 2.0.36 (2026-12-11)

flow: one store registry per kind

## 2.0.35 (2026-12-10)

Flow: bounded heartbeats and recovery; a start after a timed-out stop runs again

## 2.0.34 (2026-12-07)

Move to @leyyo/record: record stores, drivers and RecordStoreHost replace the entity store names

## 2.0.33 (2026-12-07)

Keep lease heartbeats and the run inbox safe across stops
