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
░████████░██    ░██░████████  ░███████  ░███████
   ░██   ░██    ░██░██    ░██░██    ░██░██
   ░██   ░██    ░██░██    ░██░█████████ ░███████
   ░██   ░██   ░███░███   ░██░██              ░██
    ░████ ░█████░██░██░█████  ░███████  ░███████
                ░██░██
          ░███████ ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/flow-types

The JSON shapes of the flows, for Node.js and front ends alike; types only, no dependencies, no
runtime code.

- `BlueprintJson`: a flow as it is kept, exported and drawn: `fqn`, `version`, `nodes` (an id, a
  connector `fqn@version`, its inputs, its own ports for a connector with `dynamicPorts`, a position
  for an editor) and `edges` (a source node and
  port, a target node).
- `ConnectorDescriptorJson`: a connector as an editor's palette shows it: its kind, ports with their
  kinds, the JSON Schemas of its input and output, the secrets it needs, whether it has side
  effects, its defaults and look hints.

The allowed kinds (`trigger`, `action`, ...; `positive`, `negative`, ...) are the literals
`ConnectorKindItems` and `PortKindItems` of `@leyyo/flow-engine`; here they are plain strings, so
this package needs nothing at run time.
