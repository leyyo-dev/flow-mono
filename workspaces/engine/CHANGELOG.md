# Changelog

## 0.1.38 (2026-12-29)

docs: no retry node, runs go through a queue, the servers the records tests run on

## 0.1.37 (2026-12-28)

a decision table tells which rows it answered from and the version of its table, when asked by explainAs (flow-412)

## 0.1.36 (2026-12-28)

a task may name a calendar and keeps the revision it opened with, in the isolation of its run (flow-413)

## 0.1.35 (2026-12-28)

texts of BlueprintStatus

## 0.1.34 (2026-12-28)

FlowRunCancelledError names a cancelled run (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.33 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.32 (2026-12-25)

flow: runs, timers and compensations hold on lost leases, restarts and parallel workers

## 0.1.31 (2026-12-24)

flow-engine: a call that waited for a store that did not open fails with its error, and the next one opens it again (record-39)

## 0.1.30 (2026-12-24)

a runner started late states its drain budget; a call made while a late run store opens waits for it (record-39)

## 0.1.29 (2026-12-24)

a store attached after the start is opened as it is attached (record-39)

## 0.1.28 (2026-12-23)

the memory reason: a blank option no longer hides the variable, and the first use checks a store that no start checked (prd.12)

## 0.1.27 (2026-12-15)

Connectors get a signal aborted at the step's time limit (flow-268)

## 0.1.26 (2026-12-14)

Start the flow triggers and the recovery in @OnServe, after the checks of the start (common-1774)

## 0.1.25 (2026-12-11)

saga: the run store is attached with SagaRunEntity.create().configure({ store }).attach(), sagas.configure is gone (flow-270); the flow memory refusal leads with the one-line reason (common-1872)

## 0.1.24 (2026-12-11)

flow: one store registry per kind

## 0.1.23 (2026-12-10)

Flow: bounded heartbeats and recovery; a start after a timed-out stop runs again

## 0.1.22 (2026-12-07)

Move to @leyyo/record: record stores, drivers and RecordStoreHost replace the entity store names

## 0.1.21 (2026-12-07)

Keep lease heartbeats and the run inbox safe across stops
