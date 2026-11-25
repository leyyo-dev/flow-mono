import { DeveloperError, parseInput, type DtoClass } from '@leyyo/core';
import { schemaOf } from '@leyyo/doc';
import type { ConnectorDescriptorJson, JsonSchemaObject, PortJson } from '@leyyo/flow-types';
import { ConnectorKindItems } from './connector-kind.ts';
import { PortKindItems } from './port-kind.ts';
import type { ConnectorCall, ConnectorSpec, FlowConnectors, PortSpec } from './types.ts';

const FQN_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)*\.[A-Z][A-Za-z0-9]*$/;
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const FIXED_PORTS: ReadonlySet<string> = new Set(['default', 'error']);

class FlowConnectorsImpl implements FlowConnectors {
  private readonly _pool = new Map<string, ConnectorSpec>();

  attach<I, O>(spec: ConnectorSpec<I, O>): void {
    this._check(spec as ConnectorSpec);
    const ref = `${spec.fqn}@${String(spec.version)}`;
    if (this._pool.has(ref)) {
      throw new DeveloperError(
        'leyyo.flow.engine.duplicate-connector',
        `${ref} is attached already`,
        {
          connector: ref,
          hint: 'A blueprint names a connector by its FQN and version, so the pair is attached once.',
          fix: 'Attach each connector once, or give the changed one a new version.',
        },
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
      ...(spec.input === undefined ? {} : { input: this._schemaOf(spec.input) }),
      ...(spec.output === undefined ? {} : { output: this._schemaOf(spec.output) }),
      secrets: [...(spec.secrets ?? [])],
      sideEffects: spec.sideEffects,
      defaults: { ...spec.defaults },
      look: { ...spec.look },
    }));
  }

  async execute(
    ref: string,
    call: ConnectorCall,
  ): Promise<{ readonly port: string; readonly output: unknown }> {
    const spec = this._get(ref);
    if (spec.execute === undefined) {
      const problem = `${ref} has no execute; a trigger starts runs by listening`;
      throw new DeveloperError(
        'leyyo.flow.engine.not-executable',
        problem,
        this._params(ref, problem),
      );
    }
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
    const input = this._parse(spec.input, call.input);
    const result = await spec.execute({ input, secrets, stepKey: call.stepKey });
    const port = result.port ?? 'default';
    if (!this._portsOf(spec).some((p) => p.name === port)) {
      const problem = `${ref} answered the port ${port}, which it does not have`;
      throw new DeveloperError(
        'leyyo.flow.engine.unknown-port',
        problem,
        this._params(ref, problem),
      );
    }
    return { port, output: this._parse(spec.output, result.output) };
  }

  $testReset(): void {
    this._pool.clear();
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

  /** The value cast and checked by the DTO; a JSON Schema checks nothing here. */
  private _parse(type: DtoClass | JsonSchemaObject | undefined, value: unknown): unknown {
    return typeof type === 'function' ? parseInput(value ?? {}, type) : value;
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
    if (isTrigger ? spec.listen === undefined : spec.execute === undefined) {
      const problem = isTrigger ? 'a trigger needs listen' : 'it needs execute';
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
