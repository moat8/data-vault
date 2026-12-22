/**
 * **A stable object id is provider-derived, or there is no id**.
 *
 * The prototype's `stableObjectId` (`exporter.js:37-54`) took the first non-empty of thirteen
 * provider fields and otherwise returned `crypto.randomUUID()`. In that branch the id addresses
 * nothing: the Manifest's identity index can never match, identity silently degrades to path-keyed,
 * the value is rewritten with a fresh UUID on every export, and the "object moved to a new path"
 * branch cannot fire — so a changed title reads as **delete-plus-create on the user's disk**. That
 * is the single defect this type exists to make unwritable.
 *
 * ## What the type buys and what it does not
 *
 * `ProviderObjectId` is a **branded string**: at runtime it is exactly the provider's own id, and at
 * compile time it is a type no string literal satisfies. So:
 *
 * - `stableId: crypto.randomUUID()` **does not compile**. Neither does `stableId: someString`.
 *   The only expression that produces the type is `providerObjectId(value)` below.
 * - `stableId: crypto.randomUUID() as ProviderObjectId` **does** compile — TypeScript's assertion
 *   rule only needs overlap and a phantom brand does not stop it, exactly as
 *   `platform/db/scope/vault-scope.ts` says of a forged `VaultScope`. What that costs the author is
 *   that the fallback is now **a cast in a diff** rather than a default nobody reads.
 *
 * The runtime half is `requireProviderObjectId`, which the Exporter calls on every Entity. It
 * checks the *shape* rules — a value that is empty, blank, control-bearing or absurdly long is not
 * an id — and it cannot check provenance, because at runtime a provider id and a random uuid are
 * both strings. Read that limit the way `ScopedDatabase` states its own: the property being bought
 * is that an id **reached the Entity at all**, which is exactly the line the prototype omitted.
 */

declare const PROVIDER_OBJECT_ID: unique symbol;

/** The provider's own id for an object, branded so it cannot be produced by accident. */
export type ProviderObjectId = string & { readonly [PROVIDER_OBJECT_ID]: true };

/** Thrown when an Entity's id is missing or malformed. The Exporter turns it into a failed read. */
export class NotProviderDerived extends Error {
  constructor(reason: string) {
    super(`an Entity's stable object id is not provider-derived: ${reason}`);
    this.name = "NotProviderDerived";
  }
}

/** Allows bounded compound routing identities while fitting the Manifest composite B-tree. */
const MAX_ID_BYTES = 2048;

function reject(value: unknown): string | undefined {
  if (typeof value !== "string") return `it is ${value === null ? "null" : typeof value}, not a string`;
  if (value.trim().length === 0) return "it is empty or blank";
  // C0 controls (and DEL) in an id mean a parse went wrong upstream, and one would reach a file
  // name through the Exporter's leaf rule.
  if (/[\u0000-\u001f\u007f]/.test(value)) return "it carries control characters";
  if (Buffer.byteLength(value, "utf8") > MAX_ID_BYTES) return `it is longer than ${MAX_ID_BYTES} bytes`;
  return undefined;
}

/**
 * **The one door.** An Extractor calls this with the value it read out of the provider's payload —
 * a Gmail thread id, a Notion page id, a `tl;dv` meeting id — and gets back the branded type its
 * Entity requires.
 *
 * It preserves the exact id, including significant whitespace, and refuses malformed values.
 * And the plugin type makes that declaration the thing that decides
 * whether an addressed read exists at all.
 */
export function providerObjectId(value: string): ProviderObjectId {
  const reason = reject(value);
  if (reason) throw new NotProviderDerived(reason);
  return value as ProviderObjectId;
}

/** The runtime boundary. Called by the Exporter on every Entity, before a path is built. */
export function requireProviderObjectId(value: unknown): ProviderObjectId {
  const reason = reject(value);
  if (reason) throw new NotProviderDerived(reason);
  return value as ProviderObjectId;
}
