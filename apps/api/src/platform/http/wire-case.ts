/**
 * The camelCase↔snake_case edge: internal types
 * are camelCase, the wire is `snake_case`. These two pure functions are the entire mechanism —
 * everything else in `platform/http` is Nest plumbing that calls one of them, once, at the
 * edge of a surface.
 */

/**
 * Exported for one caller outside this file: the OpenAPI generator, which has to rename the
 * *properties of a JSON Schema* rather than the keys of a payload, and must rename them by the same
 * rule the interceptor renames a response by [`platform/openapi/openapi.document.ts`]. A second
 * spelling of this regex would be a document that describes a field name the server never emits.
 */
export function camelToSnakeKey(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function snakeToCamelKey(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

/** A JSON plain object, as opposed to `null`, an array, or a class instance. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function deepMapKeys(value: unknown, mapKey: (key: string) => string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => deepMapKeys(item, mapKey));
  }
  if (isPlainObject(value)) {
    const mapped: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      mapped[mapKey(key)] = deepMapKeys(nested, mapKey);
    }
    return mapped;
  }
  return value;
}

/** Wire (`snake_case`) → internal (`camelCase`), recursively over objects and arrays. */
export function toCamelCase(value: unknown): unknown {
  return deepMapKeys(value, snakeToCamelKey);
}

/** Internal (`camelCase`) → wire (`snake_case`), recursively over objects and arrays. */
export function toSnakeCase(value: unknown): unknown {
  return deepMapKeys(value, camelToSnakeKey);
}
