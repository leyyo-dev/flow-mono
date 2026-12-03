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
- A missing path answers `null`.

| Error                   | Status | When                                               |
| ----------------------- | ------ | -------------------------------------------------- |
| `ExpressionFailedError` | 422    | the expression failed on its values (a wrong type) |

Developer errors: `leyyo.flow.expression.invalid` (does not compile, too long).
