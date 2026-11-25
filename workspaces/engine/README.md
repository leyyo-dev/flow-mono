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

 ░███████ ░████████  ░████████░██░████████  ░███████
░██    ░██░██    ░██░██    ░██░██░██    ░██░██    ░██
░█████████░██    ░██░██    ░██░██░██    ░██░█████████
░██       ░██    ░██░██   ░███░██░██    ░██░██
 ░███████ ░██    ░██ ░█████░██░██░██    ░██ ░███████
                           ░██
                     ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

# @leyyo/flow-engine

The flow engine. It knows no channel: email, SMS or HTTP are connectors that the application
attaches, each describing itself for an editor. The runner, the logic nodes and the attached stores
come next (`docs/design.md` section 4 of the repository).

## Connectors

```ts
import { Dto, Field } from '@leyyo/core';
import { flowConnectors } from '@leyyo/flow-engine';

@Dto()
class SendEmailInput {
  @Field('string') to!: string;
  @Field('string') subject!: string;
}

flowConnectors.attach({
  fqn: FQN.of('SendEmail'), // velo.notify.SendEmail
  version: 1,
  kind: 'action',
  input: SendEmailInput, // its JSON Schema is derived; its rules check the input
  ports: [{ name: 'bounced', kind: 'negative' }],
  secrets: ['MAIL_API_KEY'],
  sideEffects: true,
  look: { icon: 'mail', label: { en: 'Send an email' } },
  execute: async ({ input, secrets, stepKey }) => {
    // stepKey is the same on every try: the idempotency key of the work
    return { output: { messageId: await mail.send(input, secrets['MAIL_API_KEY'], stepKey) } };
  },
});

flowConnectors.describe(); // ConnectorDescriptorJson[] of @leyyo/flow-types, for an editor
await flowConnectors.execute('velo.notify.SendEmail@1', { input, secrets, stepKey });
```

- Kinds: `trigger` (has `listen`, no `error` port), `action`, `transform`, `logic` (have `execute`).
- Every connector has the ports `default` (`neutral`) and `error` (`error`), and may add its own
  with a kind: `positive`, `negative`, `neutral`, `warning`, `error`.
- Input and output: a DTO class (schema by `schemaOf` of `@leyyo/doc`, values checked by its field
  rules) or a JSON Schema (given as it is, nothing checked).
- A connector gets only the secrets it names.

Developer errors: `leyyo.flow.engine.invalid-connector`, `duplicate-connector`,
`unknown-connector`, `missing-secret`, `unknown-port`, `not-executable`.
