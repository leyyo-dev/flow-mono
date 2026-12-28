import { InvalidValueError, logger, ValidationError } from '@leyyo/core';
import type { JsonSchemaObject } from '@leyyo/flow-types';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('JsonSchemas'));

/** A compiled schema of Ajv: true when the value fits, its errors otherwise. */
type Check = ((value: unknown) => boolean) & {
  errors?: readonly { readonly instancePath: string; readonly message?: string }[] | null;
};

/** What the engine needs of Ajv. */
interface AjvLike {
  compile(schema: JsonSchemaObject): Check;
}

/** The class of Ajv. */
type AjvClass = new (options: object) => AjvLike;

/** The module of Ajv as `import('ajv')` gives it: CommonJS, so its class may sit one level deeper. */
interface AjvModule {
  readonly default: AjvClass | { readonly default: AjvClass };
}

/**
 * Checks values against the JSON Schemas given by hand, with Ajv when the application installed it
 * (an optional peer); without it nothing is checked and a warning is logged once.
 */
class JsonSchemas {
  private _ajv: Promise<AjvLike | undefined> | undefined;
  private readonly _checks = new WeakMap<JsonSchemaObject, Check>();

  /**
   * The value when it fits the schema.
   * @throws {ValidationError} with one `InvalidValueError` per problem, its path and message.
   */
  async check(schema: JsonSchemaObject, value: unknown): Promise<unknown> {
    const ajv = await this._load();
    if (ajv === undefined) {
      return value;
    }
    let check = this._checks.get(schema);
    if (check === undefined) {
      check = ajv.compile(schema);
      this._checks.set(schema, check);
    }
    if (check(value)) {
      return value;
    }
    const items = (check.errors ?? []).map(
      (e) =>
        new InvalidValueError({
          path: `$${e.instancePath.split('/').join('.')}`,
          reason: e.message ?? 'invalid',
        }),
    );
    throw ValidationError.of(items);
  }

  private _load(): Promise<AjvLike | undefined> {
    this._ajv ??= (import('ajv') as unknown as Promise<AjvModule>)
      .then((module) => {
        const Ajv = 'default' in module.default ? module.default.default : module.default;
        return new Ajv({ allErrors: true, strict: false });
      })
      .catch(() => {
        log.warn('ajv is not installed: the JSON Schemas of connectors check nothing');
        return undefined;
      });
    return this._ajv;
  }
}

/** The one checker of the package; never exported from it. */
export const jsonSchemas = new JsonSchemas();
