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

# @leyyo/flow

What the flows of Leyyo share: the state machines, the sagas and the flow engine keep their own
models and take their common parts from here.

- `flowRecoveries.register(name, (now) => ...)`: a kind of runs registers how it takes over the
  runs whose process died (`@leyyo/flow-engine` registers `leyyo.flow.engine`).
- `FlowHost`: joins the lifecycle when the package is imported; from the ready stage to the drain
  it runs every recovery once at start and again every `FlowSettings.intervalMs` (10000).
- `FlowDelayer`: wakes a target at a time (`schedule(target, at)`); `timerDelayer(wake)` does it
  with timers of this process, `@leyyo/flow-entity` with delayed jobs that survive restarts.

Developer errors: `leyyo.flow.duplicate-recovery`.
