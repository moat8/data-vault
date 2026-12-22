import fsp from "node:fs/promises";
import { writeFileAtomic } from "@moat8/client-core";
import type { UpdateFeed, UpdatePolicy } from "./feed.js";

/**
 * What the updater remembers between runs, in `update-state.json` in the Flavor's config dir
 *: what the last check saw, and how an update to a given version has fared.
 *
 * Two readers depend on it without the network. `status` reports it — that command's promise is
 * that it works on a plane. And the park gate reads the remembered floor on every tick, so a
 * Background service that restarts is parked from its first tick rather than for the minute until
 * its first check lands.
 *
 * The attempt counter is persisted because restarting
 * must not be a way to resume the storm. A service restarted every ten seconds would otherwise
 * re-download a broken Release every ten seconds.
 *
 * A cache, never a source of truth: anything unreadable degrades to the empty state, and losing it
 * costs one extra check or one extra download attempt.
 */
export interface UpdateState {
  /** Epoch ms of the last completed check. */
  lastCheckedAt: number | null;
  /** The Update Feed's version at the last check; `null` when the Feed could not be read. */
  latestVersion: string | null;
  /** The Update Policy's floor at the last check; `null` is no floor — including a Policy not read. */
  minSupportedVersion: string | null;
  /** The Policy's message at the last check, so a restarted service parks in the operator's words. */
  policyMessage: string | null;
  /** The version an update was last attempted to, whether it succeeded or not. */
  lastAttemptedVersion: string | null;
  /** Epoch ms of that attempt. */
  lastAttemptedAt: number | null;
  /** Consecutive failures **for `lastAttemptedVersion`**; reset when the version changes. */
  attempts: number;
  /** Why the last attempt failed, for `status`. */
  lastError: string | null;
}

export function emptyUpdateState(): UpdateState {
  return {
    lastCheckedAt: null,
    latestVersion: null,
    minSupportedVersion: null,
    policyMessage: null,
    lastAttemptedVersion: null,
    lastAttemptedAt: null,
    attempts: 0,
    lastError: null,
  };
}

/**
 * The wait after the first, second and third failure of one version: an hour, four, a day. A fourth
 * failure has no rung left, and the version is abandoned.
 */
const BACKOFF_MS = [60 * 60 * 1000, 4 * 60 * 60 * 1000, 24 * 60 * 60 * 1000] as const;

export async function loadUpdateState(file: string): Promise<UpdateState> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fsp.readFile(file, "utf8"));
  } catch {
    return emptyUpdateState();
  }
  if (typeof parsed !== "object" || parsed === null) return emptyUpdateState();
  const record = parsed as Record<string, unknown>;
  const text = (key: string): string | null => (typeof record[key] === "string" ? record[key] : null);
  const time = (key: string): number | null => (typeof record[key] === "number" ? record[key] : null);
  const attempts = record["attempts"];
  return {
    lastCheckedAt: time("lastCheckedAt"),
    latestVersion: text("latestVersion"),
    minSupportedVersion: text("minSupportedVersion"),
    policyMessage: text("policyMessage"),
    lastAttemptedVersion: text("lastAttemptedVersion"),
    lastAttemptedAt: time("lastAttemptedAt"),
    attempts: typeof attempts === "number" && Number.isInteger(attempts) && attempts >= 0 ? attempts : 0,
    lastError: text("lastError"),
  };
}

export async function saveUpdateState(file: string, state: UpdateState): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

/**
 * A check ran: when, and what the Feed and the Policy said. Written on **every** check, including
 * one that could read neither — a Policy that could not be read is written as no floor, which is the
 * conclusion the live decision drew from the same fetch, so the gate and `status` can never disagree
 * with it about whether this Device is parked.
 */
export function recordCheck(
  state: UpdateState,
  now: number,
  seen: { feed: UpdateFeed | null; policy: UpdatePolicy | null },
): UpdateState {
  return {
    ...state,
    lastCheckedAt: now,
    latestVersion: seen.feed?.version ?? null,
    minSupportedVersion: seen.policy?.minSupportedVersion ?? null,
    policyMessage: seen.policy?.message ?? null,
  };
}

/**
 * May an update to `version` be attempted now? A version never tried always may; one that failed
 * waits out its rung of the ladder, and once the ladder is spent it is refused for good — until the
 * Feed advertises a *different* version. That is the escape hatch: a bad Release is fixed by
 * publishing a better one.
 */
export function shouldAttempt(state: UpdateState, version: string, now: number): boolean {
  if (state.lastAttemptedVersion !== version) return true;
  const held = backOff(state);
  return held.kind === "none" || (held.kind === "waiting" && now >= held.until);
}

/** Where the back-off stands for the last version tried: no failure, waiting out a rung, or given up. */
export function backOff(
  state: UpdateState,
): { kind: "none" } | { kind: "waiting"; until: number } | { kind: "abandoned" } {
  if (state.attempts === 0 || state.lastAttemptedVersion === null) return { kind: "none" };
  const wait = BACKOFF_MS[state.attempts - 1];
  if (wait === undefined) return { kind: "abandoned" };
  return { kind: "waiting", until: (state.lastAttemptedAt ?? 0) + wait };
}

/**
 * About to try `version`. A different version from last time starts with a clean slate — no count
 * and no error, since the last version's failure says nothing about this one.
 */
export function recordAttempt(state: UpdateState, version: string, now: number): UpdateState {
  const same = state.lastAttemptedVersion === version;
  return {
    ...state,
    lastAttemptedVersion: version,
    lastAttemptedAt: now,
    attempts: same ? state.attempts : 0,
    lastError: same ? state.lastError : null,
  };
}

export function recordFailure(state: UpdateState, reason: string): UpdateState {
  return { ...state, attempts: state.attempts + 1, lastError: reason };
}

export function recordSuccess(state: UpdateState): UpdateState {
  return { ...state, attempts: 0, lastError: null };
}

/**
 * The server refused this version (`426 client_too_old`), as `watch` last saw it —
 * `server-refusal.json` beside `update-state.json`, so `status` can say "refused, not syncing, and
 * why no update" without the network. Its own file rather than a field of the update state: the
 * two have different writers — `watch` records the refusal the moment a loop meets it, a check may
 * be saving the update state at that moment, and one writer per file is what keeps either from
 * overwriting the other.
 *
 * `watch` writes it when the server first refuses, rewrites `reason` after every check that did
 * not update, and removes it once the server answers a pulse again. A cache like the rest:
 * unreadable is "not refused".
 */
export interface ServerRefusal {
  /** The version the server refused. A record about any other version is stale — not shown. */
  version: string;
  /** The floor the server named, when it named one. */
  minimumVersion: string | null;
  /** Epoch ms of the refusal. */
  at: number;
  /** Why no update got this Device past it, as of the last check; `null` while one is under way. */
  reason: string | null;
}

export async function loadServerRefusal(file: string): Promise<ServerRefusal | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fsp.readFile(file, "utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const { version, minimumVersion, at, reason } = record;
  if (typeof version !== "string" || typeof at !== "number") return null;
  return {
    version,
    minimumVersion: typeof minimumVersion === "string" ? minimumVersion : null,
    at,
    reason: typeof reason === "string" ? reason : null,
  };
}

export async function saveServerRefusal(file: string, refusal: ServerRefusal): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(refusal, null, 2)}\n`, { mode: 0o600 });
}

export async function clearServerRefusal(file: string): Promise<void> {
  await fsp.rm(file, { force: true });
}
