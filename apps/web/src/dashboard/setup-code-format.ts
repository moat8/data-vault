/**
 * A Setup code as someone typed it, made into the display form the desktop app's link accepts
 * (`M8-XXXX-XXXX-XXXX`) — or `null` when it cannot be one. The server's own rule, restated for the
 * one place the web takes a code in:
 * case and anything outside `[0-9A-Z]` are typing; the `M8` comes off only when the length proves it
 * is the prefix; the twelve that are left come from the code alphabet, which has no `0 1 I L O U`.
 */
const CANONICAL = /^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{12}$/;

export function setupCodeDisplay(typed: string): string | null {
  const compact = typed.toUpperCase().replaceAll(/[^0-9A-Z]/g, "");
  const canonical = compact.length === 14 && compact.startsWith("M8") ? compact.slice(2) : compact;
  if (!CANONICAL.test(canonical)) return null;
  return `M8-${canonical.slice(0, 4)}-${canonical.slice(4, 8)}-${canonical.slice(8)}`;
}
