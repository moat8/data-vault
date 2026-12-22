import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { selectFlavor } from "../flavors.cjs";
import {
  CHECK_INTERVAL_MS,
  CHECK_JITTER_MS,
  NO_SELF_UPDATE_ENV,
  type DecisionInput,
  type NoUpdateInput,
  decideUpdate,
  envDisablesUpdates,
  nextCheckDelay,
  parkReasonFor,
  whyNoUpdate,
} from "../src/update/decide.js";
import {
  SUPPORTED_FEED_SCHEMA,
  type UpdateFeed,
  type UpdatePolicy,
  parseUpdateFeed,
  parseUpdatePolicy,
  targetKey,
} from "../src/update/feed.js";
import {
  type UpdateState,
  emptyUpdateState,
  loadUpdateState,
  recordAttempt,
  recordCheck,
  recordFailure,
  recordSuccess,
  saveUpdateState,
  shouldAttempt,
} from "../src/update/state.js";
import { isBelowFloor, isNewer } from "../src/update/version.js";

const HOUR = 60 * 60 * 1000;

/**
 * The updater decides from the configured Feed and numeric `-dev.N` suffixes.
 *
 * **Nothing here downloads or executes an artifact**: a test that ran a real binary would be testing
 * the release pipeline, not the code, and would be the one test able to leave a machine worse than
 * it found it.
 */

const feedDocument = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schemaVersion: SUPPORTED_FEED_SCHEMA,
  version: "0.2.0",
  artifacts: {
    "darwin-arm64": {
      url: "https://github.com/example/cli-releases/download/v0.2.0/cli-darwin-arm64.gz",
      sha256: "a".repeat(64),
      size: 38502912,
    },
  },
  ...overrides,
});

describe("parseUpdateFeed — strict where it decides what gets executed", () => {
  it("accepts the Feed's shape", () => {
    const feed = parseUpdateFeed(feedDocument());

    expect(feed?.version).toBe("0.2.0");
    expect(feed?.artifacts["darwin-arm64"]).toEqual({
      url: "https://github.com/example/cli-releases/download/v0.2.0/cli-darwin-arm64.gz",
      sha256: "a".repeat(64),
      size: 38502912,
    });
  });

  it("ignores fields it has never heard of, so the Feed can grow", () => {
    const feed = parseUpdateFeed(feedDocument({ channel: "beta", minSupportedVersion: "9.9.9" }));
    expect(feed?.version).toBe("0.2.0");
    // The floor is the Update Policy's, in its own file: a Feed that carries one does not resurrect it.
    expect(feed).not.toHaveProperty("minSupportedVersion");
  });

  it("refuses a schemaVersion it does not know, rather than guessing at the rest", () => {
    // The one field checked strictly: an unknown schema must be a clean refusal by an old client,
    // never a silent mis-parse (rustup, `self_update` and the Google Cloud SDK arrived at this alone).
    expect(parseUpdateFeed(feedDocument({ schemaVersion: 2 }))).toBeNull();
    expect(parseUpdateFeed(feedDocument({ schemaVersion: "1" }))).toBeNull();
    expect(parseUpdateFeed(feedDocument({ schemaVersion: undefined }))).toBeNull();
  });

  it("refuses a Feed that is not an object, has no usable version, or has no artifacts", () => {
    const cases: [string, unknown][] = [
      ["not an object", 42],
      ["null", null],
      ["a missing version", feedDocument({ version: undefined })],
      ["an empty version", feedDocument({ version: "" })],
      ["no artifacts key", feedDocument({ artifacts: undefined })],
      ["an empty artifacts map", feedDocument({ artifacts: {} })],
    ];
    for (const [label, body] of cases) expect(parseUpdateFeed(body), label).toBeNull();
  });

  it("drops an artifact whose digest is unusable rather than accepting it unverified", () => {
    const feed = parseUpdateFeed(
      feedDocument({
        artifacts: {
          "darwin-arm64": { url: "https://x/y.gz", sha256: "A".repeat(64), size: 1 },
          "linux-x64": { url: "https://x/z.gz", sha256: "b".repeat(64), size: 1 },
        },
      }),
    );
    expect(Object.keys(feed?.artifacts ?? {})).toEqual(["linux-x64"]);
  });

  it("drops an artifact with a plain-http url, a short digest, a zero size or a string size", () => {
    const cases: [string, unknown][] = [
      ["a plain-http url", { url: "http://x/y.gz", sha256: "b".repeat(64), size: 1 }],
      ["a short digest", { url: "https://x/y.gz", sha256: "b".repeat(63), size: 1 }],
      ["a zero size", { url: "https://x/y.gz", sha256: "b".repeat(64), size: 0 }],
      ["a string size", { url: "https://x/y.gz", sha256: "b".repeat(64), size: "1" }],
    ];
    for (const [label, artifact] of cases) {
      expect(parseUpdateFeed(feedDocument({ artifacts: { "linux-x64": artifact } })), label).toBeNull();
    }
  });
});

/**
 * The Update Policy's only power is to make a Device stop, so the safe failure is to ignore it:
 * every document it cannot read means "no floor".
 */
describe("parseUpdatePolicy — lenient, because its only power is to stop a Device", () => {
  it("accepts the desktop's shape", () => {
    expect(parseUpdatePolicy({ minSupportedVersion: "0.2.0" })).toEqual({
      minSupportedVersion: "0.2.0",
      message: null,
    });
  });

  it("carries the operator's message, because the kill-switch has to be able to speak", () => {
    expect(parseUpdatePolicy({ minSupportedVersion: "0.2.0", message: "0.1.9 corrupts files — reinstall" })).toEqual({
      minSupportedVersion: "0.2.0",
      message: "0.1.9 corrupts files — reinstall",
    });
  });

  it("reads a document with no usable floor as no floor rather than as an error", () => {
    const cases: [string, unknown][] = [
      ["not an object", 42],
      ["null", null],
      ["an empty document", {}],
      ["a non-string floor", { minSupportedVersion: 2 }],
      ["a floor that is missing", { message: "reinstall" }],
    ];
    for (const [label, body] of cases) expect(parseUpdatePolicy(body), label).toBeNull();
  });

  it("ignores a message that is not a string, rather than refusing the floor over it", () => {
    expect(parseUpdatePolicy({ minSupportedVersion: "0.2.0", message: 7 })).toEqual({
      minSupportedVersion: "0.2.0",
      message: null,
    });
  });

  it("checks no schemaVersion, and ignores one if it is there", () => {
    expect(parseUpdatePolicy({ schemaVersion: 99, minSupportedVersion: "0.2.0" })?.minSupportedVersion).toBe("0.2.0");
  });
});

describe("targetKey — which artifact this Device asks for", () => {
  it("uses the runtime's own tokens, with no mapping table to drift", () => {
    expect(targetKey({ platform: "linux", arch: "x64", arm64Hardware: false })).toBe("linux-x64");
    expect(targetKey({ platform: "linux", arch: "arm64", arm64Hardware: true })).toBe("linux-arm64");
    expect(targetKey({ platform: "darwin", arch: "arm64", arm64Hardware: true })).toBe("darwin-arm64");
    expect(targetKey({ platform: "darwin", arch: "x64", arm64Hardware: false })).toBe("darwin-x64");
  });

  it("asks for the arm64 artifact when an x64 binary runs under Rosetta on Apple Silicon", () => {
    // `process.arch` reports the *running* binary's architecture, so an x64 build on Apple Silicon
    // says `x64` and would keep updating itself to x64 for ever.
    expect(targetKey({ platform: "darwin", arch: "x64", arm64Hardware: true })).toBe("darwin-arm64");
  });

  it("probes the hardware only where the answer can matter, and survives a probe that fails", () => {
    let probed = 0;
    const probe = (): boolean => {
      probed += 1;
      throw new Error("sysctl: unknown oid");
    };
    expect(targetKey({ platform: "linux", arch: "x64", arm64Hardware: probe })).toBe("linux-x64");
    expect(targetKey({ platform: "darwin", arch: "arm64", arm64Hardware: probe })).toBe("darwin-arm64");
    expect(probed).toBe(0);
    // An Intel Mac has no `hw.optional.arm64` at all: a failed probe keeps it on x64, never the wrong slice.
    expect(targetKey({ platform: "darwin", arch: "x64", arm64Hardware: probe })).toBe("darwin-x64");
    expect(probed).toBe(1);
  });
});

describe("version ordering", () => {
  it("orders by semver rather than by string", () => {
    expect(isNewer("0.10.0", "0.9.0")).toBe(true);
    expect(isNewer("0.9.0", "0.10.0")).toBe(false);
    expect(isNewer("0.2.0", "0.2.0")).toBe(false);
    expect(isBelowFloor("0.9.0", "0.10.0")).toBe(true);
    expect(isBelowFloor("0.10.0", "0.10.0")).toBe(false);
  });

  it("counts the dev build number, so a dev Device follows every dev Release", () => {
    // Ignoring prerelease suffixes would freeze every dev Device on its first
    // build of an X.Y.Z.
    expect(isNewer("0.2.0-dev.58", "0.2.0-dev.57")).toBe(true);
    expect(isNewer("0.2.0-dev.57", "0.2.0-dev.58")).toBe(false);
    expect(isNewer("0.2.0-dev.58", "0.2.0-dev.58")).toBe(false);
    // Numerically, not as text: build 100 comes after build 99.
    expect(isNewer("0.2.0-dev.100", "0.2.0-dev.99")).toBe(true);
    // A new base version outranks any build of the old one.
    expect(isNewer("0.3.0-dev.1", "0.2.0-dev.900")).toBe(true);
  });

  it("puts a release after its own prereleases, as semver does", () => {
    expect(isNewer("0.2.0", "0.2.0-dev.58")).toBe(true);
    expect(isNewer("0.2.0-dev.58", "0.2.0")).toBe(false);
  });

  it("ignores build metadata for ordering", () => {
    expect(isNewer("0.2.0+abc", "0.2.0")).toBe(false);
    expect(isNewer("0.2.1+abc", "0.2.0")).toBe(true);
  });

  it("judges the floor by the X.Y.Z core only, as the desktop and the server do", () => {
    // So a dev build of 0.2.0 is not below a 0.2.0 floor; to kill a bad dev build, bump the patch.
    expect(isBelowFloor("0.2.0-dev.1", "0.2.0")).toBe(false);
    expect(isBelowFloor("0.2.0-dev.1", "0.2.1")).toBe(true);
    expect(isBelowFloor("0.1.0+abc123", "0.2.0")).toBe(true);
    expect(isBelowFloor("0.2.0", "0.2.0-dev.9")).toBe(false);
  });

  it("fails open on anything it cannot parse — never below the floor, never newer", () => {
    // A malformed floor must never park a Device, and a malformed Feed must never move one.
    expect(isBelowFloor("not-a-version", "0.2.0")).toBe(false);
    expect(isBelowFloor("0.1.0", "latest")).toBe(false);
    expect(isBelowFloor("0.1", "0.2.0")).toBe(false);
    expect(isNewer("banana", "0.1.0")).toBe(false);
    expect(isNewer("0.9.0", "")).toBe(false);
    expect(isNewer("0.3.0-", "0.2.0")).toBe(false);
    expect(isNewer("v0.3.0", "0.2.0")).toBe(false);
  });
});

describe("the back-off ladder", () => {
  const state = (overrides: Partial<UpdateState> = {}): UpdateState => ({
    ...emptyUpdateState(),
    lastAttemptedVersion: "0.2.0",
    lastAttemptedAt: 0,
    ...overrides,
  });

  it("always allows a version it has never tried", () => {
    expect(shouldAttempt(state({ lastAttemptedVersion: "0.1.0", attempts: 9 }), "0.2.0", 0)).toBe(true);
  });

  it("allows a version that has been tried but has not failed", () => {
    expect(shouldAttempt(state({ attempts: 0 }), "0.2.0", 0)).toBe(true);
  });

  it.each([
    [1, HOUR],
    [2, 4 * HOUR],
    [3, 24 * HOUR],
  ])("after failure %i holds off for its rung: 1 h, then 4 h, then 24 h", (attempts, wait) => {
    const failed = state({ attempts, lastAttemptedAt: 1_000_000 });
    expect(shouldAttempt(failed, "0.2.0", 1_000_000 + wait - 1)).toBe(false);
    expect(shouldAttempt(failed, "0.2.0", 1_000_000 + wait)).toBe(true);
  });

  it("abandons the version once the ladder is spent", () => {
    // Re-downloading the same broken artifact on every check is, on a runner nobody reads, a
    // silent bandwidth leak.
    expect(shouldAttempt(state({ attempts: 4, lastAttemptedAt: 0 }), "0.2.0", 365 * 24 * HOUR)).toBe(false);
  });

  it("frees the Device again the moment the Feed advertises a different version", () => {
    // The escape hatch, and the only rollback story there is: a bad Release is fixed by a better one.
    const spent = state({ attempts: 4, lastError: "smoke test failed" });
    expect(shouldAttempt(spent, "0.3.0", 0)).toBe(true);
    // A new version starts with a clean slate: the old version's failure is not this one's.
    expect(recordAttempt(spent, "0.3.0", 5)).toMatchObject({ attempts: 0, lastError: null });
  });

  it("keeps counting while the version stays the same, and forgets on success", () => {
    const tried = recordAttempt(state({ attempts: 2 }), "0.2.0", 99);
    expect(tried).toMatchObject({ attempts: 2, lastAttemptedAt: 99 });
    expect(recordFailure(tried, "sha256 mismatch")).toMatchObject({ attempts: 3, lastError: "sha256 mismatch" });
    expect(recordSuccess(recordFailure(tried, "boom"))).toMatchObject({ attempts: 0, lastError: null });
  });
});

describe("update state on disk", () => {
  let root: string;
  let file: string;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-update-state-"));
    file = path.join(root, "update-state.json");
  });
  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it("round-trips 0600, remembering what the last check saw so `status` never has to fetch", async () => {
    const checked = recordCheck(await loadUpdateState(file), 1234, {
      feed: { version: "0.3.0", artifacts: {} },
      policy: { minSupportedVersion: "0.2.0", message: "reinstall" },
    });
    const saved = recordFailure(recordAttempt(checked, "0.3.0", 1234), "no space left");
    await saveUpdateState(file, saved);

    expect(await loadUpdateState(file)).toEqual(saved);
    expect(saved).toMatchObject({
      lastCheckedAt: 1234,
      latestVersion: "0.3.0",
      minSupportedVersion: "0.2.0",
      policyMessage: "reinstall",
    });
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
  });

  it("records a Feed or Policy it could not read as exactly that, on every check", () => {
    const earlier = recordCheck(emptyUpdateState(), 1, {
      feed: { version: "0.3.0", artifacts: {} },
      policy: { minSupportedVersion: "0.2.0", message: "reinstall" },
    });
    // The persisted floor must match what the live decision concluded from the same fetch — no
    // Policy is no floor — so the gate and `status` can never disagree about being parked.
    expect(recordCheck(earlier, 2, { feed: null, policy: null })).toMatchObject({
      lastCheckedAt: 2,
      latestVersion: null,
      minSupportedVersion: null,
      policyMessage: null,
    });
  });

  it("degrades to the empty state rather than throwing on anything unreadable", async () => {
    expect(await loadUpdateState(path.join(root, "absent.json"))).toEqual(emptyUpdateState());

    await fsp.writeFile(file, "{ not json");
    expect(await loadUpdateState(file)).toEqual(emptyUpdateState());

    await fsp.writeFile(file, '{"attempts":"lots","lastCheckedAt":"soon","minSupportedVersion":2}');
    expect(await loadUpdateState(file)).toEqual(emptyUpdateState());
  });
});

describe("decideUpdate — apply, nothing, or park", () => {
  const feed: UpdateFeed = {
    version: "0.2.0",
    artifacts: { "linux-x64": { url: "https://x/y.gz", sha256: "c".repeat(64), size: 10 } },
  };
  const floor = (minSupportedVersion: string, message: string | null = null): UpdatePolicy => ({
    minSupportedVersion,
    message,
  });
  const input = (overrides: Partial<DecisionInput> = {}): DecisionInput => ({
    currentVersion: "0.1.0",
    feed,
    policy: floor("0.2.0"),
    updates: undefined,
    pinnedVersion: undefined,
    envDisabled: false,
    target: "linux-x64",
    ...overrides,
  });

  // ---- updates on ----------------------------------------------------------------------------

  it("on, above the floor, something newer: apply", () => {
    expect(decideUpdate(input({ policy: floor("0.1.0") }))).toEqual({
      action: "apply",
      version: "0.2.0",
      artifact: feed.artifacts["linux-x64"],
      belowFloor: false,
    });
  });

  it("on, below the floor: apply, and say so", () => {
    expect(decideUpdate(input())).toMatchObject({ action: "apply", version: "0.2.0", belowFloor: true });
  });

  it("an absent `updates` key means on — the default is not written into the file", () => {
    expect(decideUpdate(input({ updates: undefined })).action).toBe("apply");
    expect(decideUpdate(input({ updates: "auto" })).action).toBe("apply");
  });

  it("follows the dev Flavor's Releases build by build", () => {
    const devFeed: UpdateFeed = { ...feed, version: "0.2.0-dev.58" };
    expect(
      decideUpdate(input({ currentVersion: "0.2.0-dev.57", feed: devFeed, policy: floor("0.0.0") })),
    ).toMatchObject({ action: "apply", version: "0.2.0-dev.58" });
  });

  it("on, already current: nothing", () => {
    expect(decideUpdate(input({ currentVersion: "0.2.0" }))).toEqual({
      action: "none",
      reason: "up-to-date",
      belowFloor: false,
    });
  });

  it("on, but nothing published for this platform: nothing", () => {
    expect(decideUpdate(input({ target: "linux-arm64" }))).toMatchObject({ action: "none", reason: "no-artifact" });
  });

  it("on, but no Feed could be read: nothing — an outage at GitHub never stops a Device", () => {
    expect(decideUpdate(input({ feed: null, policy: null }))).toEqual({
      action: "none",
      reason: "no-feed",
      belowFloor: false,
    });
    expect(decideUpdate(input({ feed: null }))).toEqual({ action: "none", reason: "no-feed", belowFloor: true });
  });

  // ---- refused by the server (426) -----------------------------------------------

  it("refused, and the newest Release clears the server's floor: apply", () => {
    expect(decideUpdate(input({ serverMinimum: "0.2.0" }))).toMatchObject({ action: "apply", version: "0.2.0" });
  });

  it("refused, and the newest Release is itself below the server's floor: nothing — it would only be refused again", () => {
    expect(decideUpdate(input({ serverMinimum: "0.3.0" }))).toEqual({
      action: "none",
      reason: "below-server-floor",
      version: "0.2.0",
      serverMinimum: "0.3.0",
      belowFloor: true,
    });
  });

  it("does not hold an update back on a server floor it cannot parse", () => {
    expect(decideUpdate(input({ serverMinimum: "latest" }))).toMatchObject({ action: "apply" });
  });

  // ---- updates off ---------------------------------------------------------------------------

  it("updates off, pinned or switched off by the environment, above the floor: nothing, whatever the Feed offers", () => {
    const cases: [string, Partial<DecisionInput>, string][] = [
      ["off", { updates: "off" as const }, "off"],
      ["pinned", { pinnedVersion: "0.1.0" }, "pinned"],
      ["switched off by the environment", { envDisabled: true, updates: "auto" as const }, "env"],
    ];
    for (const [label, how, reason] of cases) {
      expect(decideUpdate(input({ ...how, policy: floor("0.1.0") })), label).toEqual({
        action: "none",
        reason,
        belowFloor: false,
      });
    }
  });

  it("updates off, pinned or switched off by the environment, below the floor: park — the floor never overrides updates being off", () => {
    // Forcing an update the owner switched off, on a machine nobody watches, cannot be undone; a
    // parked Device can.
    const cases: [string, Partial<DecisionInput>, string][] = [
      ["off", { updates: "off" as const }, "off"],
      ["pinned", { pinnedVersion: "0.1.0" }, "pinned"],
      ["switched off by the environment", { envDisabled: true }, "env"],
    ];
    for (const [label, how, reason] of cases) {
      const decision = decideUpdate(input(how));

      expect(decision, label).toMatchObject({ action: "park", reason, floor: "0.2.0" });
      if (decision.action !== "park") throw new Error("unreachable");
      expect(decision.message, label).toContain("0.1.0");
      expect(decision.message, label).toContain("0.2.0");
      expect(decision.message, label).toContain("below the minimum supported");
    }
  });

  it("parks on the Policy alone, with no Feed at all — the case the kill-switch exists for", () => {
    expect(decideUpdate(input({ feed: null, updates: "off" }))).toMatchObject({ action: "park", reason: "off" });
  });

  it("says it in the operator's words when the Policy has some", () => {
    const decision = decideUpdate(input({ updates: "off", policy: floor("0.2.0", "0.1.x corrupts files — reinstall") }));
    expect(decision).toMatchObject({ action: "park", message: "0.1.x corrupts files — reinstall" });
  });

  it("does not park on a floor it cannot parse, or when there is no Policy", () => {
    expect(decideUpdate(input({ updates: "off", policy: floor("latest") }))).toMatchObject({ action: "none", reason: "off" });
    expect(decideUpdate(input({ updates: "off", policy: null }))).toMatchObject({ action: "none", reason: "off" });
  });

  it("does not park a dev build on a floor of its own X.Y.Z", () => {
    expect(
      decideUpdate(input({ updates: "off", currentVersion: "0.2.0-dev.3", policy: floor("0.2.0") })),
    ).toMatchObject({ action: "none", reason: "off" });
  });
});

/**
 * The park verdict from what is on disk — the persisted floor and message, the config, the env —
 * which is what the gate asks every tick and what `status` reports. It must say exactly what the
 * live decision says from the same inputs.
 */
describe("parkReasonFor", () => {
  const base = {
    currentVersion: "0.1.0",
    minSupportedVersion: "0.2.0" as string | null,
    policyMessage: null as string | null,
    updates: undefined,
    pinnedVersion: undefined,
    envDisabled: false,
  };

  it("never parks a Device whose updates are on — it is updated instead", () => {
    expect(parkReasonFor(base)).toBeNull();
    expect(parkReasonFor({ ...base, updates: "auto" })).toBeNull();
  });

  it("parks below the floor with updates off, pinned, or switched off by the environment", () => {
    for (const how of [{ updates: "off" as const }, { pinnedVersion: "0.1.0" }, { envDisabled: true }]) {
      expect(parkReasonFor({ ...base, ...how })).toContain("below the minimum supported 0.2.0");
    }
  });

  it("says what the live decision would have said, operator's message included", () => {
    const live = decideUpdate({
      currentVersion: "0.1.0",
      feed: null,
      policy: { minSupportedVersion: "0.2.0", message: "reinstall now" },
      updates: "off",
      pinnedVersion: undefined,
      envDisabled: false,
      target: "linux-x64",
    });
    expect(live.action === "park" && live.message).toBe(
      parkReasonFor({ ...base, updates: "off", policyMessage: "reinstall now" }),
    );
  });

  it("names the remedy that matches why updates are off", () => {
    expect(parkReasonFor({ ...base, updates: "off" })).toMatch(/"updates": "auto"/);
    expect(parkReasonFor({ ...base, pinnedVersion: "0.1.0" })).toMatch(/pinnedVersion/);
    expect(parkReasonFor({ ...base, envDisabled: true })).toMatch(new RegExp(NO_SELF_UPDATE_ENV));
  });

  it("does not park above the floor, on no floor, or on a floor it cannot parse", () => {
    expect(parkReasonFor({ ...base, updates: "off", minSupportedVersion: "0.1.0" })).toBeNull();
    expect(parkReasonFor({ ...base, updates: "off", minSupportedVersion: null })).toBeNull();
    expect(parkReasonFor({ ...base, updates: "off", minSupportedVersion: "latest" })).toBeNull();
  });
});

describe("the environment override", () => {
  it("switches self-update off for 1, true, yes and please", () => {
    // An operator who wrote `please` meant it; a kill switch that silently did nothing is worse.
    for (const value of ["1", "true", "yes", "please"]) {
      expect(envDisablesUpdates({ [NO_SELF_UPDATE_ENV]: value }), JSON.stringify(value)).toBe(true);
    }
  });

  it("leaves it on for empty, 0, false, no and blank", () => {
    for (const value of ["", "0", "false", "no", "  "]) {
      expect(envDisablesUpdates({ [NO_SELF_UPDATE_ENV]: value }), JSON.stringify(value)).toBe(false);
    }
  });

  it("is off when the variable is not set at all", () => {
    expect(envDisablesUpdates({})).toBe(false);
  });
});

describe("the check cadence", () => {
  it("is an hour, ±5 minutes, drawn afresh each time", () => {
    // The jitter keeps a fleet installed from one image from hitting GitHub in lockstep.
    const MINUTE = HOUR / 60;
    expect(CHECK_INTERVAL_MS).toBe(HOUR);
    expect(CHECK_JITTER_MS).toBe(5 * MINUTE);
    expect(nextCheckDelay(() => 0)).toBe(HOUR - 5 * MINUTE);
    expect(nextCheckDelay(() => 0.999999)).toBeLessThan(HOUR + 5 * MINUTE);
    expect(nextCheckDelay(() => 0.5)).toBe(HOUR);
  });
});

/**
 * The server refused this version (`426`) and the check that followed did not replace
 * the binary — `watch` stays up and says why, every time it checks, and `status` repeats it. Each
 * answer names what a person can do about it, which is the whole value of the line.
 */
describe("whyNoUpdate — why a Device the server refuses is not healing", () => {
  const flavor = selectFlavor({ MOAT8_CLI_RELEASES_REPO: "example-org/vault-cli-releases" });
  const install = `curl -fsSL ${flavor.installerUrl} | sh`;
  const artifact = { url: "https://x/y.gz", sha256: "c".repeat(64), size: 10 };
  const applyTo = (version: string) => ({ action: "apply", version, artifact, belowFloor: false }) as const;
  const input = (overrides: Partial<NoUpdateInput> = {}): NoUpdateInput => ({
    attempt: { kind: "checked", decision: { action: "none", reason: "up-to-date", belowFloor: false }, outcome: "none" },
    currentVersion: "0.1.0",
    state: emptyUpdateState(),
    updates: undefined,
    pinnedVersion: undefined,
    envDisabled: false,
    flavor,
    ...overrides,
  });

  it("a copy that never updates itself: the Flavor's install line", () => {
    expect(whyNoUpdate(input({ attempt: { kind: "cannot-update" } }))).toBe(
      `this copy does not update itself — reinstall with \`${install}\``,
    );
  });

  it("self-update switched off: the switch as it stands, what undoes it, and the install line", () => {
    const why = whyNoUpdate(
      input({
        updates: "off",
        attempt: { kind: "checked", decision: { action: "none", reason: "off", belowFloor: false }, outcome: "none" },
      }),
    );
    expect(why).toContain('self-update is off ("updates": "off" in config.json)');
    expect(why).toContain('Set "updates": "auto" in config.json');
    expect(why).toContain(install);
  });

  it("a pin — also when the Policy's floor parked it — names the pin", () => {
    const why = whyNoUpdate(
      input({
        pinnedVersion: "0.1.0",
        attempt: {
          kind: "checked",
          decision: { action: "park", reason: "pinned", floor: "0.2.0", message: "reinstall" },
          outcome: "none",
        },
      }),
    );
    expect(why).toContain("self-update is off (pinned to 0.1.0)");
    expect(why).toContain('Remove "pinnedVersion"');
  });

  it("nothing newer published: says so — the fix is a Release, not the Device", () => {
    expect(whyNoUpdate(input())).toBe("nothing newer than 0.1.0 is published yet");
  });

  it("no Feed, or no build for this platform", () => {
    const none = (reason: "no-feed" | "no-artifact"): NoUpdateInput =>
      input({ attempt: { kind: "checked", decision: { action: "none", reason, belowFloor: false }, outcome: "none" } });
    expect(whyNoUpdate(none("no-feed"))).toMatch(/the Update Feed could not be read/);
    expect(whyNoUpdate(none("no-artifact"))).toMatch(/no build for this platform/);
  });

  it("on offer, but this `watch` was typed by hand: the install line, or the Background service", () => {
    const why = whyNoUpdate(input({ attempt: { kind: "checked", decision: applyTo("0.3.0"), outcome: "not-attempted" } }));
    expect(why).toContain("0.3.0 is available");
    expect(why).toContain("started by hand");
    expect(why).toContain(install);
    expect(why).toContain(`${flavor.command} install`);
  });

  it("an update that failed: the reason and when it is tried again", () => {
    const failedAt = Date.parse("2026-09-10T06:00:00.000Z");
    const state = recordFailure(recordAttempt(emptyUpdateState(), "0.3.0", failedAt), "sha256 mismatch");
    for (const outcome of ["failed", "held-off"] as const) {
      const why = whyNoUpdate(input({ state, attempt: { kind: "checked", decision: applyTo("0.3.0"), outcome } }));
      expect(why).toBe("the update to 0.3.0 failed (sha256 mismatch) — next try after 2026-09-10T07:00:00.000Z");
    }
  });

  it("an update given up on: waits for a different Release, and meanwhile the install line", () => {
    let state = recordAttempt(emptyUpdateState(), "0.3.0", 0);
    for (let failure = 0; failure < 4; failure += 1) state = recordFailure(state, "smoke test failed");
    const why = whyNoUpdate(input({ state, attempt: { kind: "checked", decision: applyTo("0.3.0"), outcome: "held-off" } }));
    expect(why).toContain("given up until a different Release is published");
    expect(why).toContain(install);
  });

  it("another process holds the update lock", () => {
    expect(whyNoUpdate(input({ attempt: { kind: "checked", decision: applyTo("0.3.0"), outcome: "busy" } }))).toMatch(
      /another process is updating/,
    );
  });

  it("the newest Release is itself below the server's floor: names both, and that a newer one is needed", () => {
    const why = whyNoUpdate(
      input({
        attempt: {
          kind: "checked",
          decision: { action: "none", reason: "below-server-floor", version: "0.2.0", serverMinimum: "0.3.0", belowFloor: false },
          outcome: "none",
        },
      }),
    );
    expect(why).toBe("the newest Release, 0.2.0, is itself below the server's minimum 0.3.0 — a newer one has to be published");
  });

  it("a check that failed outright: says so, rather than leaving `status` waiting on it", () => {
    expect(whyNoUpdate(input({ attempt: { kind: "check-failed", message: "EACCES: update-state.json" } }))).toBe(
      "the update check failed (EACCES: update-state.json)",
    );
  });
});
