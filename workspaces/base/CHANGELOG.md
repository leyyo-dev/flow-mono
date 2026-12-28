# Changelog

## 0.1.19 (2026-12-28)

a task may name a calendar and keeps the revision it opened with, in the isolation of its run (flow-413)

## 0.1.18 (2026-12-28)

texts of BlueprintStatus

## 0.1.17 (2026-12-28)

FlowRunCancelledError names a cancelled run (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.16 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.15 (2026-12-25)

flow: runs, timers and compensations hold on lost leases, restarts and parallel workers

## 0.1.14 (2026-12-14)

Start the flow triggers and the recovery in @OnServe, after the checks of the start (common-1774)

## 0.1.13 (2026-12-11)

use backgroundWork's { isPending } instead of deferring the run by hand (common-1567)

## 0.1.12 (2026-12-10)

flow: a plain stop waits without a limit, FlowRecoveryStoppedError; fsm writes x-leyyo

## 0.1.11 (2026-12-10)

Flow: bounded heartbeats and recovery; a start after a timed-out stop runs again

## 0.1.10 (2026-12-07)

Keep lease heartbeats and the run inbox safe across stops
