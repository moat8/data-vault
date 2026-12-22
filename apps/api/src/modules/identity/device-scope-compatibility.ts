import { VERIFIED_SCOPE_EDIT_BUILDS } from "./scope-edit-builds.js";

// The shipped version forms only: never drop a prerelease suffix as the ordinary Sync floor does.
function parseVersion(version: unknown): bigint[] | null {
  if (typeof version !== "string" || version.length > 40) return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-dev\.(0|[1-9]\d*))?$/.exec(version);
  return match ? match.slice(1).filter((part) => part !== undefined).map(BigInt) : null;
}

/** Last-known software compatibility shared by Dashboard and scope Save; never an ordinary Sync gate. */
export function supportsDeviceScopeEditing(kind: unknown, version: unknown): boolean {
  if (kind !== "cli" && kind !== "desktop") return false;
  const reported = parseVersion(version);
  if (!reported) return false;
  const channel = reported.length === 4 ? "dev" : "production";
  const minimum = parseVersion(VERIFIED_SCOPE_EDIT_BUILDS[kind][channel]);
  if (!minimum || minimum.length !== reported.length) return false;
  for (let index = 0; index < minimum.length; index++) {
    if (reported[index]! !== minimum[index]!) return reported[index]! > minimum[index]!;
  }
  return true;
}
