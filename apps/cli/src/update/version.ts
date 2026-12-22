/**
 * Version ordering for self-update, dependency-free on purpose — twenty lines of
 * arithmetic are cheaper than a semver package in a single-file binary.
 *
 * Two questions, answered differently:
 *
 * - **"Is it newer?"** is full semver precedence, prerelease included, so `0.2.0-dev.58` is newer
 *   than `0.2.0-dev.57`. Ignoring prerelease suffixes would freeze every dev Device on its first build of an `X.Y.Z`.
 * - **"Is it below the floor?"** compares the `X.Y.Z` core only, as the desktop and the server do
 *  : a dev build of `0.2.0` is not below a `0.2.0` floor. To kill a bad dev build, the
 *   operator bumps the patch.
 *
 * **Unparseable input fails open** on both: never newer (a Feed we cannot read never moves a
 * Device) and never below the floor (a Policy we cannot read never parks one).
 */

interface Version {
  core: [number, number, number];
  /** Dot-separated prerelease identifiers; empty for a release. */
  prerelease: string[];
}

const IDENTIFIER = "[0-9A-Za-z-]+";
const VERSION = new RegExp(
  `^(\\d+)\\.(\\d+)\\.(\\d+)(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?(?:\\+${IDENTIFIER}(?:\\.${IDENTIFIER})*)?$`,
);

function parseVersion(text: string): Version | null {
  const match = VERSION.exec(text.trim());
  if (!match) return null;
  const core = [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number];
  if (!core.every(Number.isSafeInteger)) return null;
  return { core, prerelease: match[4] === undefined ? [] : match[4].split(".") };
}

function compareCore(left: Version, right: Version): -1 | 0 | 1 {
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i]! < right.core[i]!) return -1;
    if (left.core[i]! > right.core[i]!) return 1;
  }
  return 0;
}

/** Semver §11: a release outranks its prereleases; identifiers compare numerically when both are numbers. */
function comparePrerelease(left: string[], right: string[]): -1 | 0 | 1 {
  if (left.length === 0 || right.length === 0) {
    if (left.length === right.length) return 0;
    return left.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const a = left[i];
    const b = right[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const numericA = /^\d+$/.test(a);
    const numericB = /^\d+$/.test(b);
    if (numericA && numericB) {
      const difference = Number(a) - Number(b);
      if (difference !== 0) return difference < 0 ? -1 : 1;
    } else if (numericA !== numericB) {
      return numericA ? -1 : 1;
    } else if (a !== b) {
      return a < b ? -1 : 1;
    }
  }
  return 0;
}

/** Is `candidate` strictly newer than `current`, by full semver precedence? Unparseable: `false`. */
export function isNewer(candidate: string, current: string): boolean {
  const left = parseVersion(candidate);
  const right = parseVersion(current);
  if (!left || !right) return false;
  const core = compareCore(left, right);
  if (core !== 0) return core === 1;
  return comparePrerelease(left.prerelease, right.prerelease) === 1;
}

/** Is `current`'s `X.Y.Z` below `floor`'s? Prerelease and build ignored. Unparseable: `false`. */
export function isBelowFloor(current: string, floor: string): boolean {
  const left = parseVersion(current);
  const right = parseVersion(floor);
  if (!left || !right) return false;
  return compareCore(left, right) === -1;
}
