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

 ░███████░██    ░██░████████ ░██░████░███████  ░███████░███████ ░██ ░███████ ░████████
░██    ░██░██  ░██ ░██    ░██░███   ░██    ░██░██     ░██       ░██░██    ░██░██    ░██
░█████████ ░█████  ░██    ░██░██    ░█████████ ░███████░███████ ░██░██    ░██░██    ░██
░██       ░██  ░██ ░███   ░██░██    ░██              ░██     ░██░██░██    ░██░██    ░██
 ░███████░██    ░██░██░█████ ░██     ░███████  ░███████░███████ ░██ ░███████ ░██    ░██
                   ░██
                   ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

Stability: experimental, no stability promise yet.

# @leyyo/flow-expression

Expressions for the flows of `@leyyo/flow-engine`, on [JSONata](https://jsonata.org): a safe
language that computes values from the values it is given, without `eval`.

```ts
import '@leyyo/flow-expression'; // attaches the Expression node
import { flowExpressions } from '@leyyo/flow-expression';

await flowExpressions.evaluate('$sum(items.(price * qty))', order); // 54
```

```ts
{
  id: 'total',
  connector: 'leyyo.flow.expression.Expression@1',
  inputs: { expression: '$sum(items.(price * qty))', values: { items: '{{$input.items}}' } },
}
// the output: { value: 54 }
```

- The expression reads only `values` (`$` and its fields); references fill `values`, never the
  expression (a literal input), and `flowEngine.check` refuses `{{` in it, so a value of the run
  never becomes text of the expression (flow-t181).
- `flowEngine.check` refuses an expression that does not compile or is longer than 4000
  characters (`flowExpressions.check`); compiled expressions are kept (500 at most).
- An expression runs in a process of its own beside the service (at most 4, started when they are
  needed, ended after a minute without work), over a copy of `values`: plain data, no functions. It is stopped after 2 seconds, at
  64 MB, or with a value longer than 5 million characters as JSON, wherever it is: an endless
  recursion, a huge range, a regular expression that backtracks (flow-t306). The others go on
  (flow-t307). So a tenant or a user may write expressions; each still costs up to 2 seconds of a
  process, so limit how many one caller may start.
- A missing path answers `null`.

| Error                   | Status | When                                                          |
| ----------------------- | ------ | ------------------------------------------------------------- |
| `ExpressionFailedError` | 422    | the expression failed on its values (a wrong type)            |
| `ExpressionLimitError`  | 422    | the expression passed its `limit`: `time`, `memory` or `size` |

Developer errors: `leyyo.flow.expression.invalid` (does not compile, too long).
