import { DeveloperError } from '@leyyo/core';

/**
 * The options of a setup of a store on entities: given once by `configure`, needed by `attach`.
 * Not exported from the package.
 */
export class SetupOptions<O> {
  private _options: O | undefined;

  constructor(
    private readonly _name: string,
    private readonly _kind: string,
    private readonly _setup: string,
  ) {}

  /**
   * Keeps the options of `configure`.
   * @throws {DeveloperError} `leyyo.flow.entity.configured` when called twice.
   */
  set(options: O): void {
    if (this._options !== undefined) {
      throw new DeveloperError(
        'leyyo.flow.entity.configured',
        `The ${this._kind} store ${this._name} is configured`,
        { kind: this._kind, name: this._name, fix: 'Call configure once per setup.' },
      );
    }
    this._options = options;
  }

  /**
   * The options for `attach`.
   * @throws {DeveloperError} `leyyo.flow.entity.not-configured` without `configure`.
   */
  get(): O {
    if (this._options === undefined) {
      throw new DeveloperError(
        'leyyo.flow.entity.not-configured',
        `The ${this._kind} store ${this._name} names no record store`,
        {
          kind: this._kind,
          name: this._name,
          fix: `${this._setup}.create('${this._name}').configure({ store: 'main' }).attach()`,
        },
      );
    }
    return this._options;
  }
}
