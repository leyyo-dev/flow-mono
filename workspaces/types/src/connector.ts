/** A JSON Schema (2020-12) object, as an editor reads it. */
export type JsonSchemaObject = Readonly<Record<string, unknown>>;

/** A text in several languages, by language code: `{ en: 'Send', tr: 'Gönder' }`. */
export type LocalText = Readonly<Record<string, string>>;

/**
 * A port of a node. `kind` is one of `positive`, `negative`, `neutral`, `warning` and `error`
 * (`PortKindItems` of `@leyyo/flow-engine`); an editor colours a port by its kind.
 */
export interface PortJson {
  /** The name edges leave by (`default`, `error`, `approve`); kebab-case. */
  readonly name: string;
  readonly kind: string;
  readonly label?: LocalText;
  /** A colour hint for this port only; the kind decides by default. */
  readonly color?: string;
}

/** How a connector looks in an editor; hints only, leyyo draws nothing. */
export interface ConnectorLookJson {
  /** An icon name of the editor's icon set. */
  readonly icon?: string;
  /** A colour hint; the kind of the connector decides by default. */
  readonly color?: string;
  readonly label?: LocalText;
  readonly description?: LocalText;
}

/** What a connector does when nothing else is said. */
export interface ConnectorDefaultsJson {
  readonly timeoutMs?: number;
  /** Tries of a failed step: how many, and the first wait, doubled up to `maxDelayMs`. */
  readonly retry?: {
    readonly times: number;
    readonly delayMs?: number;
    readonly maxDelayMs?: number;
  };
}

/**
 * A connector as an editor and an export see it: the node it adds to a palette. `kind` is one of
 * `trigger`, `action`, `transform` and `logic` (`ConnectorKindItems` of `@leyyo/flow-engine`).
 */
export interface ConnectorDescriptorJson {
  /** The FQN of the connector (`velo.notify.SendEmail`). */
  readonly fqn: string;
  /** Its version; a blueprint names `fqn@version`. */
  readonly version: number;
  readonly kind: string;
  /** Every port, `default` and `error` first. */
  readonly ports: readonly PortJson[];
  /** Whether a node of it gives ports of its own (`NodeJson.ports`). */
  readonly dynamicPorts: boolean;
  /** The schema of its input, for the form of a node; missing when it takes none. */
  readonly input?: JsonSchemaObject;
  /** The schema of its output, which later nodes read. */
  readonly output?: JsonSchemaObject;
  /** The `$config` keys it needs; given to it as values, never shown. */
  readonly secrets: readonly string[];
  /** Whether it changes something outside the run (a mail, a record); a simulation never runs it. */
  readonly sideEffects: boolean;
  readonly defaults: ConnectorDefaultsJson;
  readonly look: ConnectorLookJson;
}
