/**
 * Canonical client-side types. These are what the sync engine, the pulse loop and both
 * frontends speak. The Device API's wire shapes live in `@moat8/contract` and are translated to
 * these — and only these — inside `Moat8V1Backend`.
 */

/** Which frontend this install is. Recorded in a Local Vault's ownership claim. */
export type ClientKind = "cli" | "desktop";

/** Identity this install presents to the server on every request. */
export interface ClientInfo {
  /** The install's stable UUID — sent as `x-moat8-client-id`. */
  id: string;
  /** Human label, e.g. `"laptop · CLI"` — sent as `x-moat8-client-name`. */
  name: string;
  /** Client version — sent as `x-moat8-client-version`. */
  version: string;
  /** `process.platform` — sent as `x-moat8-client-platform`, shown in the Device's details. */
  platform: string;
  kind: ClientKind;
}

/**
 * One file in a Vault's Manifest. Diff key is `path` + `contentHash`.
 *
 * **Four fields, where the prototype served fifteen**. A field lives here only if
 * sync or repair needs it: the title and the permalink were display data derived from message
 * content and reach the user inside the rendered file instead; `sourceType`, `sourceObjectId` and
 * `sourceConnectionId` are the *server's*, for routing preparation and scoping a Device.
 *
 * There is no `deleted`: a tombstone is transient server-side and never reaches a Device, so
 * deletion arrives as **absence from the listing** — which is what makes the safety floor
 * load-bearing rather than decorative.
 */
export interface ManifestLine {
  path: string;
  /**
   * The change detector. `@moat8/contract` requires it, so it arrives non-empty; the type stays a
   * plain string because an empty hash never matches anything — a file whose content identity we
   * were not told cannot be skipped, which is the safe way to be wrong.
   */
  contentHash: string;
  sizeBytes: number;
  kind: string;
}

export interface ManifestPage {
  items: ManifestLine[];
  /** `null` when this was the last page. */
  nextCursor: string | null;
  /**
   * The Manifest's version, compared for equality only.
   *
   * It is also the **authoritative-empty marker** the safety floor needs: `null` (a server that
   * does not report one) or `"0"` means never reconciled and nothing may be deleted locally, while
   * `≥ "1"` with zero items is a legitimately empty Vault.
   */
  manifestVersion: string | null;
}

export type RefreshState = "idle" | "queued" | "running";

/** What a Vault's server-side Refresh loop (contour R) was doing at pulse time. */
export interface PulseRefresh {
  state: RefreshState;
  /** True when this Device's demand joined a refresh that was already in flight. */
  reused: boolean;
  lastRefreshAt: string | null;
}

export interface InstructionsSnapshot {
  version: string;
  files: Array<{ path: string; content: string }>;
}

export interface PulseResult {
  instructionsVersion?: string;
  /**
   * `false` when the server has no pulse endpoint yet. The loop then degrades to a plain
   * interval instead of failing.
   */
  supported: boolean;
  status: "behind" | "up_to_date";
  manifestVersion: string | null;
  refresh: PulseRefresh;
  /** How often the server wants to be pulsed. Defaulted when the server says nothing. */
  pulseIntervalSeconds: number;
  /** How long to hold off while a refresh is running. */
  retryAfterSeconds: number | null;
}

/**
 * What the server says about one path a pass could not fetch.
 *
 * The client reports facts and the server prices them, so these are answers rather than
 * instructions the client chose: `queued` means wait, `available` means try again now, `gone` means
 * the file is not in this Device's Manifest and the local copy must go, and `unretrievable` means
 * **the file exists at the Source and its content will not be handed over**.
 *
 * ⚠ **The last two used to be one answer, and merging them deleted people's files.** `gone` is
 * acted on by removing the local copy, which is right for a file that has left the Vault and
 * catastrophic for one that is sitting in somebody's Drive and merely could not be exported. That
 * is the same substitution — *could not fetch* read as *was deleted* — that the server's ninth
 * outcome exists to refuse; it was reintroduced here, at the last hop, by giving
 * both facts one name. They are two names now, and the deletion hangs off only one of them.
 */
export type PrepareOutcome = "queued" | "available" | "gone" | "unretrievable";

/**
 * Why a file's content will never arrive — a **closed set the server chooses from**, never the
 * Source's own words.
 *
 * A client that rendered a provider's string would print text nobody here controls, cannot
 * translate, and cannot stop from carrying a stranger's file name into a terminal and a log file on
 * disk. The words a person reads are this package's and the CLI's; the server sends the verdict.
 *
 * - `too_large` — bigger than it can be fetched at. Actionable: split it, and it syncs.
 * - `refused_by_source` — the Source would not hand the content over. Not fixed by shrinking
 *   anything, and the wide value: every reason the server could not name lands here.
 */
export type UnretrievableReason = "too_large" | "refused_by_source";

export interface PrepareResult {
  path: string;
  outcome: PrepareOutcome;
  /** The bounded server wait, on `queued` only; preparation may be blocked. */
  retryAfterSeconds: number | null;
  /** Why the content will not arrive, on `unretrievable` only. */
  unretrievableReason?: UnretrievableReason;
}

/** The answer to one `prepare` call: a verdict per path, and one interval for the whole pass. */
export interface PrepareReport {
  results: PrepareResult[];
  /**
   * How long to defer the **pass** — the longest wait this call named — or `null` when nothing was
   * queued, in which case there is nothing to wait for and the next pass starts immediately.
   */
  retryAfterSeconds: number | null;
}

/**
 * The four ways asking for a file's bytes can end.
 *
 * They are outcomes rather than errors because three of them are **normal**: a Buffer miss is the
 * expected cost of storing nothing, an oversized file is a permanent product answer,
 * and a file that left the Manifest between listing and download is a race the next pass settles.
 * Only a transport failure throws.
 */
export type DownloadResult =
  /** Bytes are on the way. `contentLength` is `null` when the response was streamed without one. */
  | { outcome: "streaming"; stream: AsyncIterable<Uint8Array>; contentLength: number | null }
  /** Absent from the Delivery Buffer. Report it to `prepare` and try again. */
  | { outcome: "missing" }
  /** Larger than this server delivers. Nothing is remembered about it; the next pass asks again. */
  | { outcome: "too-large"; limitBytes: number | null }
  /** Not in this Device's Manifest at all. */
  | { outcome: "gone" };

/** A Vault this install syncs, and the folder it syncs into. */
export interface LocalVault {
  vaultId: string;
  /** Stable, human-facing name; also the CLI's selector and the folder name. */
  label: string;
  /** Absolute path of the Local Vault folder. */
  path: string;
}
