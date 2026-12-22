/**
 * The Setup code in a link the dashboard hands back, `<scheme>://enroll?code=M8-XXXX-XXXX-XXXX`.
 *
 * Strict on purpose: the web always emits the display form the mint returned, verbatim, so anything
 * else reaching this app's scheme is somebody else's link and yields nothing. The whole string is
 * matched rather than parsed, so no user-info, fragment, stray separator or second parameter can ride
 * along. A returned code is only ever put in the Connect field; redeeming it is still the person's click.
 */
const CODE = "(M8-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})";

export function parseEnrollLink(url: string, scheme: string): string | null {
  const escaped = scheme.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped}://enroll/?\\?code=${CODE}$`).exec(url)?.[1] ?? null;
}
