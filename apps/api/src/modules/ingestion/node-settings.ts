/**
 * **Per-node settings, as the things outside a plugin need to know about them** — the reserved config
 * key and how to read it.
 *
 * ⚠ **`nodeSettings` is a convention, not a port slot**, exactly as `selection` and `horizonDays`
 * are. A Source that serves settings on its browse tree declares the key in its own `configSchema`
 * and names the setting keys in `SelectionDeclaration.nodeSettingKeys`;
 * `SourceRegistry.#assertNodeSettingsHaveSomewhereToLive` holds the two against each other at boot.
 *
 * ## A list, never a map keyed by node id
 *
 * The wire edge renames every object key between `snake_case` and `camelCase`, recursively
 * (`platform/http/wire-case.ts`), so a map keyed by `public.order_items` would be stored as
 * `public.orderItems` and never match again. Values pass untouched, which is why `selection` works,
 * and why this is `{ node, key, value }[]` (§17 C13). On the wire the key is `node_settings`.
 *
 * When two entries share a `(node, key)` the last wins; a save rewrites the list without duplicates.
 */

/** The key a Source's own config schema declares node settings under, read by every generic path. */
export const NODE_SETTINGS_KEY = "nodeSettings";

/** One stored choice: `value` for setting `key` on browse node `node`. */
export interface NodeSettingEntry {
  readonly node: string;
  readonly key: string;
  readonly value: string;
}

/**
 * **The stored choices, as a lookup by node then key; the last entry for a pair wins.**
 *
 * Defensive, like `selectionIdsOf`: a config with no list, or entries that are not three strings,
 * read as nothing stored. The boot tooth makes a malformed list a stored-config bug, not user input.
 */
export function nodeSettingsOf(config: unknown): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const byNode = new Map<string, Map<string, string>>();
  if (config === null || typeof config !== "object") return byNode;
  const list = (config as Record<string, unknown>)[NODE_SETTINGS_KEY];
  if (!Array.isArray(list)) return byNode;
  for (const entry of list as unknown[]) {
    if (!isEntry(entry)) continue;
    const forNode = byNode.get(entry.node) ?? new Map<string, string>();
    forNode.set(entry.key, entry.value);
    byNode.set(entry.node, forNode);
  }
  return byNode;
}

function isEntry(value: unknown): value is NodeSettingEntry {
  if (value === null || typeof value !== "object") return false;
  const { node, key, value: chosen } = value as Record<string, unknown>;
  return typeof node === "string" && typeof key === "string" && typeof chosen === "string";
}
