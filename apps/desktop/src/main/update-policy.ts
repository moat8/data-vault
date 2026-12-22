/**
 * The Update Policy kill-switch, plus the tiny semver compare it needs.
 *
 * A static `policy.json` committed to the public releases repo carries `minSupportedVersion`
 * (+ optional message). A client below that floor turns its normal "install later" offer into a
 * blocking prompt. This module lives in `main/`, not `shared/`, on purpose: it has real runtime
 * code (a `fetch`, a parser), and the sandboxed preload — which may load nothing runtime — must
 * never pull it in.
 */

export interface UpdatePolicy {
  minSupportedVersion: string;
  message?: string;
}

/**
 * Fetch and validate the Update Policy. Returns `null` on any failure — a network error, a
 * non-2xx response, a body that isn't JSON, or one missing a string `minSupportedVersion` —
 * so a broken or unreachable policy simply means "no floor", never a crash. Uses the global
 * `fetch` (Electron main / Node 20), so nothing Electron is imported here.
 */
export async function fetchUpdatePolicy(url: string): Promise<UpdatePolicy | null> {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return null;
    const record = body as Record<string, unknown>;
    if (typeof record.minSupportedVersion !== "string") return null;
    const policy: UpdatePolicy = { minSupportedVersion: record.minSupportedVersion };
    if (typeof record.message === "string") policy.message = record.message;
    return policy;
  } catch {
    return null;
  }
}

/**
 * A small, pure, dependency-free semver compare: is `current` strictly below the floor `min`?
 * Parses `major.minor.patch`, ignoring any build/prerelease suffix (`-beta`, `+sha`). An
 * unparseable version on either side is treated as NOT below the floor — a malformed input
 * must never force a blocking prompt.
 */
export function isBelowFloor(current: string, min: string): boolean {
  const a = parseVersion(current);
  const b = parseVersion(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! < b[i]!) return true;
    if (a[i]! > b[i]!) return false;
  }
  return false;
}

/** Parse `major.minor.patch` (suffixes ignored) into a numeric triple, or null if it can't. */
function parseVersion(version: string): [number, number, number] | null {
  const core = version.trim().split(/[-+]/)[0] ?? "";
  const parts = core.split(".");
  if (parts.length !== 3) return null;
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return [nums[0]!, nums[1]!, nums[2]!];
}
