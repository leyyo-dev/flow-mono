import { DeveloperError } from '@leyyo/core';

/** Reads the secrets that connectors name. */
class ConnectorSecrets {
  /**
   * The secrets of the keys a connector names.
   * @throws {DeveloperError} `leyyo.flow.engine.missing-secret` for one the reader lacks.
   */
  of(
    ref: string,
    keys: readonly string[],
    read: (key: string) => string | undefined,
  ): Record<string, string> {
    const secrets: Record<string, string> = {};
    for (const key of keys) {
      const value = read(key);
      if (value === undefined) {
        const problem = `${ref} needs the secret ${key}, which the flow lacks`;
        throw new DeveloperError('leyyo.flow.engine.missing-secret', problem, {
          connector: ref,
          problem,
          hint: 'A connector gets only the secrets it names, read by flowEngine.use({ secrets }).',
          fix: 'Give the secret where the application configures its secrets, or correct the connector that names it.',
        });
      }
      secrets[key] = value;
    }
    return secrets;
  }
}

/** The one reader of secrets of the package; never exported from it. */
export const connectorSecrets = new ConnectorSecrets();
