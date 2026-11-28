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

                           ░██
                           ░██
 ░███████  ░███████  ░████████ ░███████
░██    ░██░██    ░██░██    ░██░██    ░██
░██       ░██    ░██░██    ░██░█████████
░██    ░██░██    ░██░██   ░███░██
 ░███████  ░███████  ░█████░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

Stability: experimental — 0.x, no stability promise yet.

# @leyyo/flow-code

Code typed into the blueprints of `@leyyo/flow-engine`, **off by default**: JavaScript run in
QuickJS on WebAssembly, a fresh sandbox per run, with time and memory limits and no network, files,
timers or host objects.

Code kept in a database and written in an editor is remote code execution unless it is isolated;
prefer a transform connector written in the repository (reviewed, tested). Switch this on only when
people outside the team must write code, and grant `flowCode.permission`
(`leyyo.flow.code.write`) only to them where blueprints are saved.

```ts
import { flowCode } from '@leyyo/flow-code';

flowCode.enable({ timeoutMs: 100, memoryBytes: 16 * 1024 * 1024 }); // the defaults
```

```ts
{
  id: 'map',
  connector: 'leyyo.flow.code.Code@1',
  inputs: {
    code: 'return { ref: input.id.toUpperCase(), lines: input.items.length };',
    input: '{{$input}}',
  },
}
// the output: { value: { ref: 'P-7', lines: 2 } }
```

- The code is the body of a function of `input`; what it returns goes out as JSON. What JSON
  cannot keep goes out as JSON does: `undefined` or a function as `null`, a function in a list as
  `null`, a field holding one left out.
- Before `enable()` the `Code` node is not attached, so `flowEngine.check` refuses a blueprint that
  uses it, and `flowCode.run` is the developer error `leyyo.flow.code.disabled`.
- `flowEngine.check` refuses empty code and code longer than 20000 characters.

| Error             | Status | When                                             |
| ----------------- | ------ | ------------------------------------------------ |
| `CodeLimitError`  | 422    | stopped at its `time`, `memory` or `stack` limit |
| `CodeFailedError` | 422    | the code threw (`name`, `reason`)                |
