import { describe, expect, it } from "vitest";
import {
  MAX_PREPARE_PATHS,
  manifestLineSchema,
  manifestPageSchema,
  prepareOutcomeSchema,
  prepareRequestSchema,
  prepareResponseSchema,
  unretrievableReasonSchema,
  pulseRequestSchema,
  pulseResponseSchema,
  redeemRequestSchema,
  redeemResponseSchema,
  revokeSelfResponseSchema,
} from "@moat8/contract";

/**
 * The Device API's six calls, as `apps/api` serves them.
 *
 * These schemas are **strict**, and that is the whole point of the file: the tests below are mostly
 * about what is now *refused*. Tolerance was correct while this package described a server written
 * elsewhere; against our own server it would let a wrong server pass silently instead of failing a
 * test. The prototype's shapes did not become optional — they moved to `@moat8/client-core`'s
 * `backend/legacy-v1.wire.ts` and were deleted with it when that adapter went.
 *
 * Agreement with the running server is *not* asserted here — nothing in this package can see
 * `apps/api`. It is proved by parsing real response bodies in
 * `apps/api/test/integration/device-wire-contract.test.ts`.
 */

describe("manifestLineSchema", () => {
  it("parses the four fields a Device is served, and nothing else survives", () => {
    const line = manifestLineSchema.parse({
      path: "fixture/2026/06/a.md",
      content_hash: "e3b0c44298fc1c14",
      size_bytes: 1,
      kind: "note",
      // The prototype's eleven surplus fields. Stripped rather than carried: a client that keeps
      // them is a client that can start acting on them.
      title: "an email subject, verbatim",
      source_url: "https://mail.google.com/x",
      source_object_id: "msg_1",
    });

    expect(line).toEqual({
      path: "fixture/2026/06/a.md",
      content_hash: "e3b0c44298fc1c14",
      size_bytes: 1,
      kind: "note",
    });
  });

  it("refuses a line missing any of the four — this server always sends all of them", () => {
    const complete = { path: "a.md", content_hash: "h", size_bytes: 1, kind: "note" };

    for (const absent of ["path", "content_hash", "size_bytes", "kind"] as const) {
      const { [absent]: _dropped, ...rest } = complete;
      expect(manifestLineSchema.safeParse(rest).success, `${absent} must be required`).toBe(false);
    }
    expect(manifestLineSchema.safeParse(complete).success).toBe(true);
  });

  it("refuses the prototype's nulls and its stringly-typed size", () => {
    const base = { path: "a.md", content_hash: "h", size_bytes: 1, kind: "note" };

    expect(manifestLineSchema.safeParse({ ...base, content_hash: null }).success).toBe(false);
    expect(manifestLineSchema.safeParse({ ...base, kind: null }).success).toBe(false);
    expect(manifestLineSchema.safeParse({ ...base, size_bytes: "42" }).success).toBe(false);
  });

  it("has no `deleted` field, because a tombstone never reaches a Device", () => {
    const line = manifestLineSchema.parse({
      path: "a.md",
      content_hash: "h",
      size_bytes: 1,
      kind: "note",
      deleted: true,
    });

    // Deletion arrives as absence from the listing, which is what makes the client's floor
    // load-bearing rather than decorative.
    expect(Object.keys(line).sort()).toEqual(["content_hash", "kind", "path", "size_bytes"]);
  });
});

describe("manifestPageSchema", () => {
  it("parses a page, with one spelling of the cursor and a required version", () => {
    const page = manifestPageSchema.parse({
      items: [{ path: "a.md", content_hash: "h", size_bytes: 1, kind: "note" }],
      next_cursor: "Zml4dHVyZS9hLm1k",
      manifest_version: "7",
    });

    expect(page.items).toHaveLength(1);
    expect(page.next_cursor).toBe("Zml4dHVyZS9hLm1k");
    expect(page.manifest_version).toBe("7");
  });

  it("refuses the prototype's `nextCursor`, and refuses a page with no version at all", () => {
    expect(manifestPageSchema.safeParse({ items: [], nextCursor: "c1", manifest_version: "1" }).success).toBe(
      false,
    );
    expect(manifestPageSchema.safeParse({ items: [], next_cursor: null }).success).toBe(false);
  });

  it("accepts the last page, and the two emptinesses the safety floor must tell apart", () => {
    const never = manifestPageSchema.parse({ items: [], next_cursor: null, manifest_version: "0" });
    const legitimately = manifestPageSchema.parse({ items: [], next_cursor: null, manifest_version: "1" });

    // `"0"` is *never reconciled*, and a Device may delete nothing on it; `"1"` with no items is a
    // Vault whose only Connection was disconnected.
    expect(never.manifest_version).toBe("0");
    expect(legitimately.manifest_version).toBe("1");
  });
});

describe("pulseRequestSchema", () => {
  it("requires manifest_version and lets it be null — never absent", () => {
    expect(pulseRequestSchema.parse({ manifest_version: null }).manifest_version).toBeNull();
    expect(pulseRequestSchema.parse({ manifest_version: "3" }).manifest_version).toBe("3");
    expect(pulseRequestSchema.safeParse({}).success).toBe(false);
  });
});

describe("pulseResponseSchema", () => {
  it("parses the answer the loop acts on, field for field", () => {
    const pulse = pulseResponseSchema.parse({
      status: "behind",
      manifest_version: "42",
      refresh: { state: "running", reused: true, last_refresh_at: "2026-07-23T12:00:00.000Z" },
      pulse_interval_seconds: 45,
      retry_after_seconds: 60,
    });

    expect(pulse.refresh.state).toBe("running");
    expect(pulse.pulse_interval_seconds).toBe(45);
    expect(pulse.retry_after_seconds).toBe(60);
  });

  it("carries a null retry_after when no refresh is running, and an always-present refresh", () => {
    const pulse = pulseResponseSchema.parse({
      status: "up_to_date",
      manifest_version: "0",
      refresh: { state: "idle", reused: false, last_refresh_at: null },
      pulse_interval_seconds: 45,
      retry_after_seconds: null,
    });

    expect(pulse.retry_after_seconds).toBeNull();
    expect(pulse.refresh.last_refresh_at).toBeNull();
  });

  it("refuses a refresh state it does not know, rather than degrading to idle", () => {
    // Inside a version changes are additive only, so a fourth state is a `/v2`. The
    // old `.catch("idle")` would have turned a wrong server into a quietly wrong client.
    expect(
      pulseResponseSchema.safeParse({
        status: "up_to_date",
        manifest_version: "1",
        refresh: { state: "some-future-state", reused: false, last_refresh_at: null },
        pulse_interval_seconds: 45,
        retry_after_seconds: null,
      }).success,
    ).toBe(false);
  });

  it("refuses a response with no interval, and one with no refresh block", () => {
    const complete = {
      status: "behind",
      manifest_version: "1",
      refresh: { state: "idle", reused: false, last_refresh_at: null },
      pulse_interval_seconds: 45,
      retry_after_seconds: null,
    };

    const { pulse_interval_seconds: _interval, ...noInterval } = complete;
    const { refresh: _refresh, ...noRefresh } = complete;
    expect(pulseResponseSchema.safeParse(noInterval).success).toBe(false);
    expect(pulseResponseSchema.safeParse(noRefresh).success).toBe(false);
  });
});

describe("prepareRequestSchema", () => {
  it("is a set of facts, and force_full_sync is not one of them", () => {
    expect(prepareRequestSchema.parse({ paths: ["a.md", "b.md"] }).paths).toEqual(["a.md", "b.md"]);
    expect(prepareRequestSchema.safeParse({ force_full_sync: true }).success).toBe(false);
  });

  it("refuses an empty list and one past the server's cap", () => {
    expect(prepareRequestSchema.safeParse({ paths: [] }).success).toBe(false);
    expect(
      prepareRequestSchema.safeParse({ paths: Array.from({ length: MAX_PREPARE_PATHS }, (_, i) => `f${i}.md`) })
        .success,
    ).toBe(true);
    expect(
      prepareRequestSchema.safeParse({
        paths: Array.from({ length: MAX_PREPARE_PATHS + 1 }, (_, i) => `f${i}.md`),
      }).success,
    ).toBe(false);
  });
});

describe("prepareOutcomeSchema and the verdict beside it", () => {
  /**
   * ⚠⚠ **The two outcomes this schema exists to keep apart**. `gone` is not only an
   * answer, it is an instruction: a Device acts on it by deleting its local copy. `unretrievable`
   * means the file is **still at the Source** and its content will not be handed over. They were one
   * value until 2026-08-07, and a document sitting safely in somebody's Drive was erased from their
   * disk because of it.
   */
  it("carries four outcomes, and gone is not the one that means undeliverable", () => {
    expect(prepareOutcomeSchema.options).toEqual(["queued", "available", "gone", "unretrievable"]);
  });

  it("carries a closed verdict and refuses the provider's own words", () => {
    // A client may render only what this enum admits. The Source's sentence — which we do not
    // control, cannot translate, and cannot stop from carrying a stranger's file name — stays on
    // the server.
    expect(unretrievableReasonSchema.options).toEqual(["too_large", "refused_by_source"]);
    expect(unretrievableReasonSchema.safeParse("This file is too large to be exported.").success).toBe(false);
  });

  it("puts the verdict on unretrievable and leaves every other outcome without one", () => {
    const parsed = prepareResponseSchema.parse({
      results: [
        { path: "a.md", outcome: "gone" },
        { path: "b.md", outcome: "unretrievable", unretrievable_reason: "too_large" },
      ],
      retry_after_seconds: null,
    });

    expect(parsed.results[0]?.unretrievable_reason).toBeUndefined();
    expect(parsed.results[1]?.unretrievable_reason).toBe("too_large");
    // A verdict the client does not know is a body it refuses outright rather than renders blankly.
    expect(
      prepareResponseSchema.safeParse({
        results: [{ path: "a.md", outcome: "unretrievable", unretrievable_reason: "vibes" }],
        retry_after_seconds: null,
      }).success,
    ).toBe(false);
  });
});

describe("prepareResponseSchema", () => {
  it("parses all three outcomes in one answer, with the pass's interval on the envelope", () => {
    const report = prepareResponseSchema.parse({
      results: [
        { path: "present.md", outcome: "available" },
        { path: "absent.md", outcome: "queued", retry_after_seconds: 30 },
        { path: "never-existed.md", outcome: "gone" },
      ],
      retry_after_seconds: 30,
    });

    expect(report.results.map((result) => result.outcome)).toEqual(["available", "queued", "gone"]);
    expect(report.results[1]?.retry_after_seconds).toBe(30);
    expect(report.retry_after_seconds).toBe(30);
  });

  it("carries a null interval when nothing was queued — the client's signal not to sleep", () => {
    const report = prepareResponseSchema.parse({
      results: [{ path: "a.md", outcome: "available" }],
      retry_after_seconds: null,
    });

    expect(report.retry_after_seconds).toBeNull();
  });

  it("refuses the prototype's job envelope and an outcome it does not know", () => {
    expect(
      prepareResponseSchema.safeParse({ id: "job_1", status: "queued", connections: [{ id: "a" }] }).success,
    ).toBe(false);
    expect(
      prepareResponseSchema.safeParse({ results: [{ path: "a.md", outcome: "purged" }], retry_after_seconds: null })
        .success,
    ).toBe(false);
  });
});

describe("redeemRequestSchema", () => {
  it("requires the device name a person will see in their Device list", () => {
    expect(redeemRequestSchema.parse({ code: "4F2K9QX7K4TP", device_name: "laptop" })).toEqual({
      code: "4F2K9QX7K4TP",
      device_name: "laptop",
    });
    expect(redeemRequestSchema.safeParse({ code: "4F2K9QX7K4TP" }).success).toBe(false);
  });
});

describe("redeemResponseSchema", () => {
  it("parses {access_token, vault_id} — the prototype's one camel leak, corrected", () => {
    expect(redeemResponseSchema.parse({ access_token: "moat8_device_secret", vault_id: "v1" })).toEqual({
      access_token: "moat8_device_secret",
      vault_id: "v1",
    });
  });

  it("refuses the prototype's spelling instead of accepting both", () => {
    expect(redeemResponseSchema.safeParse({ accessToken: "x", vault: { id: "v1" } }).success).toBe(false);
    expect(redeemResponseSchema.safeParse({ access_token: "x" }).success).toBe(false);
  });
});

describe("revokeSelfResponseSchema", () => {
  it("parses the one field a Device's own off switch answers with", () => {
    expect(revokeSelfResponseSchema.parse({ revoked: true })).toEqual({ revoked: true });
    expect(revokeSelfResponseSchema.safeParse({ revoked: "yes" }).success).toBe(false);
  });
});
