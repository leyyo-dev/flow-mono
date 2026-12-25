<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
    ░████░██
   ░██   ░██
░████████░██ ░███████ ░██    ░██    ░██
   ░██   ░██░██    ░██░██    ░██    ░██
   ░██   ░██░██    ░██ ░██  ░████  ░██
   ░██   ░██░██    ░██  ░██░██ ░██░██
   ░██   ░██ ░███████    ░███   ░███
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/flow

What the flows of Leyyo share: the state machines, the sagas and the flow engine keep their own
models and take their common parts from here.

- `flowRecoveries.register(name, (now) => ...)`: a kind of runs registers how it takes over the
  runs whose process died (`@leyyo/flow-engine` registers `leyyo.flow.engine`, `@leyyo/flow-saga`
  `leyyo.flow.saga`).
- `FlowHost`: joins the lifecycle when the package is imported; from the ready stage to the drain
  it runs every recovery once at start and again every `FlowSettings.intervalMs` (10000).
  At the drain it aborts the running round's `signal` with `FlowRecoveryStoppedError` and waits
  for it: within half of the drain hook's budget, or with no time limit when `stop()` is called
  directly or the budget is `0`, so the record store never closes under a takeover that still
  writes (flow-t273, flow-t274).
- `FlowDelayer`: wakes a target at a time (`schedule(target, at)`); `timerDelayer(wake)` does it
  with the timers of `backgroundWork` of `@leyyo/core` (they never keep the process alive, and fall
  due at the next tick on an edge isolate; flow-t257), `@leyyo/flow-entity` with delayed jobs that
  survive restarts. A time further away than the longest timer of Node.js (24.8 days) is reached in
  several timers (flow-t368); before 2026-12-24 such a wake came after 24.8 days, too early. A wake of
  `timerDelayer` that runs is deferred work, so the stop of the
  application waits for it before the shutdown hooks close its stores.

- `FlowQueue`: hands work to the pods of the service (`push(target)`); `@leyyo/flow-engine` hands
  its runs to it when one is attached, and the application's worker drives them.

Developer errors: `leyyo.flow.duplicate-recovery`.
