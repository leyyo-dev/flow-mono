import { DeveloperError, parseInput, ValidationError, type DtoClass } from '@leyyo/core';
import { schemaOf } from '@leyyo/doc';
import type { ConnectorDescriptorJson, JsonSchemaObject, PortJson } from '@leyyo/flow-types';
import { ConnectorKindItems } from './connector-kind.ts';
import { jsonSchemas } from './json-schemas.ts';
import { PortKindItems } from './port-kind.ts';
import type {
  ConnectorCall,
  ConnectorSpec,
  FlowConnectors,
  PortSpec,
  StepResult,
} from './types.ts';

const FQN_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)*\.[A-Z][A-Za-z0-9]*$/;
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** The namespace of the nodes of leyyo's own packages (the engine's, `Expression`), which a test reset keeps. */
const BUILT_IN = 'leyyo.';
const FIXED_PORTS: ReadonlySet<string> = new Set(['default', 'error']);

class FlowConnectorsImpl implements FlowConnectors {
  private readonly _pool = new Map<string, ConnectorSpec>();

  attach<I, O>(spec: ConnectorSpec<I, O>): void {
    this._check(spec as ConnectorSpec);
    const ref = `${spec.fqn}@${String(spec.version)}`;
    if (this._pool.has(ref)) {
      const problem = `${ref} is attached already; give the changed connector a new version`;
      throw new DeveloperError(
        'leyyo.flow.engine.duplicate-connector',
        problem,
        this._params(ref, problem),
      );
    }
    this._pool.set(ref, Object.freeze({ ...spec }) as ConnectorSpec);
  }

  find(ref: string): ConnectorSpec | undefined {
    return this._pool.get(ref);
  }

  describe(): ConnectorDescriptorJson[] {
    return [...this._pool.values()].map((spec) => ({
      fqn: spec.fqn,
      version: spec.version,
      kind: spec.kind,
      ports: this._portsOf(spec),
      dynamicPorts: spec.dynamicPorts === true,
      ...(spec.input === undefined ? {} : { input: this._schemaOf(spec.input) }),
      ...(spec.output === undefined ? {} : { output: this._schemaOf(spec.output) }),
      secrets: [...(spec.secrets ?? [])],
      sideEffects: spec.sideEffects,
      defaults: { ...spec.defaults },
      look: { ...spec.look },
    }));
  }

  async execute(ref: string, call: ConnectorCall): Promise<StepResult> {
    const spec = this._get(ref);
    if (spec.execute === undefined) {
      const problem = `${ref} has no execute; a trigger starts runs by listening`;
      throw new DeveloperError(
        'leyyo.flow.engine.not-executable',
        problem,
        this._params(ref, problem),
      );
    }
    const secrets = this._secretsOf(ref, spec, call);
    const input = await this._inputOf(ref, spec, call);
    const result = await spec.execute({
      input,
      secrets,
      stepKey: call.stepKey,
      ...(call.node === undefined ? {} : { node: call.node }),
      signal: call.signal ?? new AbortController().signal,
    });
    const port = result.port ?? 'default';
    const isPort =
      this._portsOf(spec).some((p) => p.name === port) ||
      (call.node?.ports.includes(port) ?? false);
    if (result.isHeld !== true && result.wait === undefined && !isPort) {
      const problem = `${ref} answered the port ${port}, which it does not have`;
      throw new DeveloperError(
        'leyyo.flow.engine.unknown-port',
        problem,
        this._params(ref, problem),
      );
    }
    return {
      port,
      output: result.isHeld === true ? null : await this._checkOutput(ref, spec, result.output),
      ...(result.state === undefined ? {} : { state: result.state }),
      isHeld: result.isHeld === true,
      ...(result.wait === undefined ? {} : { wait: result.wait }),
      ...(result.cancelUpstream === true ? { cancelUpstream: true } : {}),
      ...(result.call === undefined ? {} : { call: result.call }),
    };
  }

  /** The secrets a connector names, from the call; a missing one is a developer error. */
  private _secretsOf(
    ref: string,
    spec: ConnectorSpec,
    call: ConnectorCall,
  ): Record<string, string> {
    const secrets: Record<string, string> = {};
    for (const key of spec.secrets ?? []) {
      const value = call.secrets?.[key];
      if (value === undefined) {
        const problem = `${ref} needs the secret ${key}, which the flow lacks`;
        throw new DeveloperError(
          'leyyo.flow.engine.missing-secret',
          problem,
          this._params(ref, problem),
        );
      }
      secrets[key] = value;
    }
    return secrets;
  }

  portKindOf(
    ref: string,
    port: string,
    nodePorts: readonly { readonly name: string; readonly kind: string }[] = [],
  ): string {
    const spec = this._pool.get(ref);
    const ports = spec === undefined ? [] : this._portsOf(spec);
    return [...ports, ...nodePorts].find((p) => p.name === port)?.kind ?? 'neutral';
  }

  $testReset(): void {
    for (const [ref, spec] of this._pool) {
      if (!spec.fqn.startsWith(BUILT_IN)) {
        this._pool.delete(ref);
      }
    }
  }

  private _get(ref: string): ConnectorSpec {
    const spec = this._pool.get(ref);
    if (spec === undefined) {
      const problem = `No connector ${ref} is attached`;
      throw new DeveloperError(
        'leyyo.flow.engine.unknown-connector',
        problem,
        this._params(ref, problem),
      );
    }
    return spec;
  }

  /** The ports of a connector: `default`, `error` (not for a trigger), then its own. */
  private _portsOf(spec: ConnectorSpec): PortJson[] {
    const fixed: PortJson[] =
      spec.kind === 'trigger'
        ? [{ name: 'default', kind: 'neutral' }]
        : [
            { name: 'default', kind: 'neutral' },
            { name: 'error', kind: 'error' },
          ];
    const own: PortJson[] = (spec.ports ?? []).map((p) => ({ ...p, kind: p.kind ?? 'neutral' }));
    return [...fixed, ...own];
  }

  /**
   * The input cast and checked. An input of a built-in logic node is written in the blueprint, so
   * a wrong one (a reference that led nowhere) is the developer error
   * `leyyo.flow.engine.invalid-logic`, with or without Ajv; another connector's is its caller's
   * `ValidationError`.
   */
  private async _inputOf(ref: string, spec: ConnectorSpec, call: ConnectorCall): Promise<unknown> {
    const value = call.input;
    try {
      return await this._parse(spec.input, value);
    } catch (e) {
      if (
        spec.kind !== 'logic' ||
        !spec.fqn.startsWith(BUILT_IN) ||
        !(e instanceof ValidationError)
      ) {
        throw e;
      }
      const node = call.node?.id ?? ref;
      const problem = `has an input its schema refuses: ${e.message}`;
      throw new DeveloperError('leyyo.flow.engine.invalid-logic', `The node ${node} ${problem}`, {
        node,
        problem,
        hint: 'The input of a logic node is part of the blueprint, checked when the node runs.',
        fix: 'Correct the input of the node in the blueprint.',
      });
    }
  }

  /** The value cast and checked by the DTO, or checked by the JSON Schema (with Ajv). */
  private _parse(type: DtoClass | JsonSchemaObject | undefined, value: unknown): Promise<unknown> {
    if (type === undefined) {
      return Promise.resolve(value);
    }
    return typeof type === 'function'
      ? Promise.resolve(parseInput(value ?? {}, type))
      : jsonSchemas.check(type, value ?? {});
  }

  /**
   * The output cast and checked by its DTO. A wrong output is a mistake of the connector, found
   * after its work was done, so it is a developer error, not the caller's `ValidationError`.
   */
  private async _checkOutput(ref: string, spec: ConnectorSpec, output: unknown): Promise<unknown> {
    try {
      return await this._parse(spec.output, output);
    } catch (e) {
      if (!(e instanceof ValidationError)) {
        throw e;
      }
      const count = e.items.length;
      const problem = `${ref} answered an output that breaks its output DTO (${String(count)} ${count === 1 ? 'issue' : 'issues'})`;
      throw new DeveloperError('leyyo.flow.engine.invalid-output', problem, {
        ...this._params(ref, problem),
        issues: e.items.map((i) => ({ message: i.message, path: i.params['path'] ?? null })),
      });
    }
  }

  private _schemaOf(type: DtoClass | JsonSchemaObject): JsonSchemaObject {
    return typeof type === 'function' ? schemaOf(type) : type;
  }

  private _check(spec: ConnectorSpec): void {
    const ref = `${spec.fqn}@${String(spec.version)}`;
    if (!FQN_PATTERN.test(spec.fqn)) {
      const problem = `${spec.fqn} is not an FQN`;
      throw new DeveloperError(
        'leyyo.flow.engine.invalid-connector',
        problem,
        this._params(ref, problem),
      );
    }
    if (!Number.isInteger(spec.version) || spec.version < 1) {
      const problem = `the version of ${spec.fqn} is not a whole number from 1`;
      throw new DeveloperError(
        'leyyo.flow.engine.invalid-connector',
        problem,
        this._params(ref, problem),
      );
    }
    if (!(ConnectorKindItems as readonly string[]).includes(spec.kind)) {
      const problem = `${spec.kind} is not a connector kind`;
      throw new DeveloperError(
        'leyyo.flow.engine.invalid-connector',
        problem,
        this._params(ref, problem),
      );
    }
    const isTrigger = spec.kind === 'trigger';
    const hasWorkOfKind = isTrigger
      ? spec.listen !== undefined && spec.execute === undefined
      : spec.execute !== undefined && spec.listen === undefined;
    if (!hasWorkOfKind) {
      const problem = isTrigger
        ? 'a trigger has listen and no execute'
        : 'a connector that is no trigger has execute and no listen';
      throw new DeveloperError(
        'leyyo.flow.engine.invalid-connector',
        problem,
        this._params(ref, problem),
      );
    }
    this._checkPorts(ref, spec.ports ?? []);
  }

  private _checkPorts(ref: string, ports: readonly PortSpec[]): void {
    const names = new Set<string>();
    for (const port of ports) {
      const isNameOk =
        KEBAB.test(port.name) && !FIXED_PORTS.has(port.name) && !names.has(port.name);
      const isKindOk =
        port.kind === undefined || (PortKindItems as readonly string[]).includes(port.kind);
      if (!isNameOk || !isKindOk) {
        const problem = `the port ${port.name} is not a new kebab-case name of a known kind`;
        throw new DeveloperError(
          'leyyo.flow.engine.invalid-connector',
          problem,
          this._params(ref, problem),
        );
      }
      names.add(port.name);
    }
  }

  private _params(connector: string, problem: string): Record<string, string> {
    return {
      connector,
      problem,
      hint: 'Connectors are attached by the application with flowConnectors.attach before flows run.',
      fix: 'Attach the connector, or correct its spec or the blueprint that names it.',
    };
  }
}

/** The pool of connectors: `flowConnectors.attach({ fqn, version, kind, ... })`. */
export const flowConnectors: FlowConnectors = new FlowConnectorsImpl();
