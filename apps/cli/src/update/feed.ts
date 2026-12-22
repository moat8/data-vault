import { execFileSync } from "node:child_process";

/**
 * The two static files a Device reads, both addressed by the Flavor row
 * (`updateFeedUrl`, `updatePolicyUrl`):
 *
 * - the **Update Feed**, `latest.json`, a release asset naming every platform's executable with its
 *   hash and size — never called a manifest here, which is the Vault's word;
 * - the **Update Policy**, `policy.json` on the releases repo's `main`, carrying the kill-switch
 *   floor and an optional message.
 *
 * They are two files because the kill-switch must not depend on cutting a Release: it is the lever
 * pulled when the build itself is the emergency. Neither address is the GitHub Releases **API**,
 * which allows 60 unauthenticated requests an hour per IP.
 *
 * Parsing is hand-rolled rather than zod, like the desktop's `update-policy.ts`, and never throws:
 * every malformed shape degrades to `null`. **Strict on the Feed**, whose fields decide what gets
 * downloaded and executed — an unknown `schemaVersion` is refused outright, an artifact with an
 * unusable digest is dropped. **Lenient on the Policy**, whose only power is to stop a Device, so
 * anything it cannot read means "no floor".
 */

/** The only Feed schema this build understands. A different value means "refuse, don't guess". */
export const SUPPORTED_FEED_SCHEMA = 1;

/** How long either file may take before the check gives up on it; the next check tries again. */
const FETCH_TIMEOUT_MS = 60_000;

export interface FeedArtifact {
  /** `https://` only: the digest is the integrity story, and plain HTTP would put it in anyone's hands. */
  url: string;
  /** Lowercase hex sha256 of the `.gz` **as downloaded**, not of the executable inside. */
  sha256: string;
  size: number;
}

export interface UpdateFeed {
  version: string;
  /** Keyed `<platform>-<arch>` in Node's own tokens (`darwin-arm64`, `linux-x64`). */
  artifacts: Record<string, FeedArtifact>;
}

export interface UpdatePolicy {
  minSupportedVersion: string;
  /** The operator's own words, preferred over ours when a Device parks. */
  message: string | null;
}

export function parseUpdateFeed(body: unknown): UpdateFeed | null {
  if (!isRecord(body)) return null;
  if (body["schemaVersion"] !== SUPPORTED_FEED_SCHEMA) return null;
  const version = body["version"];
  if (typeof version !== "string" || version.length === 0) return null;
  const listed = body["artifacts"];
  if (!isRecord(listed)) return null;

  const artifacts: Record<string, FeedArtifact> = {};
  for (const [key, value] of Object.entries(listed)) {
    const artifact = parseArtifact(value);
    if (artifact) artifacts[key] = artifact;
  }
  if (Object.keys(artifacts).length === 0) return null;
  return { version, artifacts };
}

/** No `schemaVersion` check: a second way to arrive at "no floor" would buy nothing. */
export function parseUpdatePolicy(body: unknown): UpdatePolicy | null {
  if (!isRecord(body)) return null;
  const floor = body["minSupportedVersion"];
  if (typeof floor !== "string") return null;
  const message = body["message"];
  return { minSupportedVersion: floor, message: typeof message === "string" ? message : null };
}

/** The Update Feed at `url`, or `null` on any failure — offline, non-2xx, not JSON, refused. */
export async function fetchUpdateFeed(url: string, signal?: AbortSignal): Promise<UpdateFeed | null> {
  return parseUpdateFeed(await fetchJson(url, signal));
}

/**
 * The Update Policy at `url`, or `null` — "no floor" — on any failure. A 404 is the normal answer
 * of a repo that never needed a floor, not an error.
 */
export async function fetchUpdatePolicy(url: string, signal?: AbortSignal): Promise<UpdatePolicy | null> {
  return parseUpdatePolicy(await fetchJson(url, signal));
}

async function fetchJson(url: string, signal: AbortSignal | undefined): Promise<unknown> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { accept: "application/json" },
    });
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

function parseArtifact(value: unknown): FeedArtifact | null {
  if (!isRecord(value)) return null;
  const { url, sha256, size } = value;
  if (typeof url !== "string" || !url.startsWith("https://")) return null;
  // A digest we cannot use is worse than no artifact: reject the entry rather than download it unverified.
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) return null;
  return { url, sha256, size };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface TargetInput {
  platform: string;
  arch: string;
  /** Is the hardware arm64? A value, or a probe asked only where the answer can change the key. */
  arm64Hardware: boolean | (() => boolean);
}

/**
 * The Feed key this Device asks for: Node's platform and arch tokens, verbatim.
 *
 * **Rosetta**: `process.arch` is the *running* binary's architecture, so an x64 build on Apple
 * Silicon says `x64` and would update itself to x64 for ever. On darwin-x64 the hardware is asked,
 * and arm64 hardware gets the arm64 artifact. A probe that fails answers "not arm64" — being wrong
 * that way only keeps a Device on x64, never moves it to a slice its CPU cannot run.
 */
export function targetKey(input: TargetInput): string {
  if (input.platform === "darwin" && input.arch === "x64") {
    let arm64 = false;
    try {
      arm64 = typeof input.arm64Hardware === "function" ? input.arm64Hardware() : input.arm64Hardware;
    } catch {
      arm64 = false;
    }
    if (arm64) return "darwin-arm64";
  }
  return `${input.platform}-${input.arch}`;
}

/** This process's key, probing `sysctl -n hw.optional.arm64` — the Installer's probe. */
export function currentTargetKey(): string {
  return targetKey({ platform: process.platform, arch: process.arch, arm64Hardware: probeArm64Hardware });
}

function probeArm64Hardware(): boolean {
  // Exits non-zero on an Intel Mac, where the key does not exist; `targetKey` reads that as "no".
  const answer = execFileSync("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"], {
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return answer.trim() === "1";
}
