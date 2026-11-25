/** `{{ path }}`: a reference to a value of the run. */
const REFERENCE = /\{\{\s*([^{}\s]+)\s*\}\}/g;
const WHOLE = /^\{\{\s*([^{}\s]+)\s*\}\}$/;

/** The values references read: `$input`, `$ctx`, `$settings` and the outputs by node id. */
type ReferenceScope = Readonly<Record<string, unknown>>;

/**
 * Fills the references of a node's inputs: a string that is one reference becomes the value
 * itself (an object stays an object); references inside a longer string become text. A path is
 * dotted (`node-2.messageId`, `$ctx.tenant`); a missing value is `undefined`, or empty in text.
 * Secrets are never in the scope: a connector gets its own.
 */
class References {
  resolve(value: unknown, scope: ReferenceScope): unknown {
    if (typeof value === 'string') {
      return this._string(value, scope);
    }
    if (Array.isArray(value)) {
      return value.map((v) => this.resolve(v, scope));
    }
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, v]) => [key, this.resolve(v, scope)]),
      );
    }
    return value;
  }

  private _string(text: string, scope: ReferenceScope): unknown {
    const whole = WHOLE.exec(text);
    if (whole?.[1] !== undefined) {
      return this._read(whole[1], scope);
    }
    return text.replace(REFERENCE, (_all, path: string) => this._text(this._read(path, scope)));
  }

  /** A value inside a text: a string as it is, a number or a boolean written out, an object as JSON. */
  private _text(value: unknown): string {
    switch (typeof value) {
      case 'string':
        return value;
      case 'number':
      case 'boolean':
      case 'bigint':
        return value.toString();
      case 'object':
        return value === null ? '' : JSON.stringify(value);
      case 'function':
      case 'symbol':
      case 'undefined':
        return '';
    }
  }

  private _read(path: string, scope: ReferenceScope): unknown {
    let current: unknown = scope;
    for (const part of path.split('.')) {
      if (typeof current !== 'object' || current === null || !Object.hasOwn(current, part)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[part];
    }
    return current;
  }
}

/** The one resolver of the package; never exported from it. */
export const references = new References();
