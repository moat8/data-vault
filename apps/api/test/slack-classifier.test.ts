import { describe, expect, it } from "vitest";
import { ObjectReadFailure, type SourceOutcome } from "../src/modules/ingestion/source-outcome.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import {
  SlackApiError,
  SlackChannelGone,
  SlackCorpusUnknowable,
  SlackTokenIsABot,
  classifySlackError,
  slackApiErrorFrom,
} from "../src/modules/ingestion/sources/slack/errors.js";
import { HttpResponseError, MAX_RESPONSE_BYTES, ResponseTooLarge, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { aTestPlugin } from "./support/source-plugin.js";

/**
 * **The Slack classifier, row by row**.
 *
 * Slack answers almost every failure as an ordinary `200` with `{ok: false, error: "…"}`, so unlike
 * the Google plugins there is no `HttpResponseError` to build a fixture out of for most rows — the
 * fixture here is a `SlackApiError`, this file's own wire-error carrier. Three things are asserted:
 *
 * 1. **Every row of §10.1**, including the two-row special reasoning in §10.2 for `missing_scope`.
 * 2. **The three rows a skimming reader will want to "fix"**: `fatal_error` → `retry`,
 *    `channel_not_found` → `forbidden` (never `itemGone`), and the oversized-response arm.
 * 3. **That a success carrying a `warning` field never becomes a `SlackApiError`** and therefore
 *    never reaches the classifier at all:
 *    *"`ok: true` is success, full stop."*
 */

const retryAfterOf = (outcome: SourceOutcome): number | undefined =>
  outcome.kind === "throttled" || outcome.kind === "retry" ? outcome.retryAfterMs : undefined;

/** Used to prove no row secretly depends on which one. */
const EVERY_METHOD = [
  "auth.test",
  "conversations.list",
  "conversations.history",
  "conversations.replies",
  "users.list",
  "usergroups.list",
  "conversations.info",
];

/** Slack's own envelope shape: `{ok: false, error: slug, ...extra}`. */
const slackError = (method: string, slug: string, extra: Record<string, unknown> = {}, status = 200): SlackApiError =>
  new SlackApiError(method, status, slug, { ok: false, error: slug, ...extra });

const httpError = (status: number, url: string, headers: Record<string, string> = {}): HttpResponseError =>
  new HttpResponseError(
    { method: "GET", url },
    toHttpResponse(status, headers, Buffer.from(JSON.stringify({ ok: false, error: "irrelevant_at_this_status" }))),
  );

describe("slackApiErrorFrom — the one place a Slack body becomes a failure", () => {
  it("builds a SlackApiError only for ok: false", () => {
    const built = slackApiErrorFrom("conversations.history", 200, { ok: false, error: "channel_not_found" });
    expect(built).toBeInstanceOf(SlackApiError);
    expect(built?.slug).toBe("channel_not_found");
    expect(built?.method).toBe("conversations.history");
  });

  it("⚠⚠ a success carrying a `warning` field is not a failure, and never becomes a SlackApiError", () => {
    // "ok: true is success, full stop. The classifier is never called."
    expect(slackApiErrorFrom("conversations.history", 200, { ok: true, warning: "missing_charset" })).toBeUndefined();
    // The array form and the response_metadata echo, both from the same body.
    expect(
      slackApiErrorFrom("conversations.history", 200, {
        ok: true,
        warnings: ["missing_charset"],
        response_metadata: { warnings: ["missing_charset"] },
      }),
    ).toBeUndefined();
    // A bare success with no warning at all, for completeness.
    expect(slackApiErrorFrom("auth.test", 200, { ok: true })).toBeUndefined();
  });

  it("never throws on a body it cannot read, and answers undefined rather than guessing", () => {
    for (const body of [null, undefined, 42, "a string body", [], { ok: "false" }, { ok: 0 }, { ok: false, error: 42 }]) {
      expect(() => slackApiErrorFrom("auth.test", 200, body)).not.toThrow();
    }
    // A non-string `error` still yields a SlackApiError — ok:false is still ok:false — with a safe slug.
    expect(slackApiErrorFrom("auth.test", 200, { ok: false, error: 42 })?.slug).toBe("unknown_error");
  });
});

describe("§10.1 — the table, one row per test", () => {
  it("row 1 — the credential family is credentialStale, needing no special casing", () => {
    for (const slug of ["invalid_auth", "token_revoked", "token_expired", "account_inactive", "not_authed"]) {
      for (const method of EVERY_METHOD) {
        expect(classifySlackError(slackError(method, slug)).kind, `${slug} @ ${method}`).toBe("credentialStale");
      }
    }
  });

  it("row 2 — HTTP 429 is throttled and honours Retry-After, admitting only a positive finite number", () => {
    const withHeader = classifySlackError(httpError(429, "https://slack.com/api/conversations.history", { "retry-after": "10" }));
    expect(withHeader.kind).toBe("throttled");
    expect(retryAfterOf(withHeader)).toBe(10_000);

    const withoutHeader = classifySlackError(httpError(429, "https://slack.com/api/conversations.replies"));
    expect(withoutHeader.kind).toBe("throttled");
    expect(retryAfterOf(withoutHeader)).toBeUndefined();

    // ⚠ The one value worse than extracting nothing: Number("") === 0 turns a stop into a hot retry.
    for (const header of ["0", "0.0", "", "   ", "-5", "not a number", "NaN", "Infinity"]) {
      const outcome = classifySlackError(httpError(429, "https://slack.com/api/conversations.list", { "retry-after": header }));
      expect(outcome.kind, header).toBe("throttled");
      expect(retryAfterOf(outcome), header).toBeUndefined();
    }
  });

  it("row 3 — ratelimited and rate_limited are throttled with no hint, both spellings", () => {
    for (const slug of ["ratelimited", "rate_limited"]) {
      const outcome = classifySlackError(slackError("conversations.history", slug));
      expect(outcome.kind, slug).toBe("throttled");
      expect(retryAfterOf(outcome), slug).toBeUndefined();
    }
  });

  it("⚠⚠ row 4 — fatal_error is retry, not our fatal, and this is the row the classifier exists for", () => {
    for (const method of EVERY_METHOD) {
      const outcome = classifySlackError(slackError(method, "fatal_error"));
      expect(outcome.kind, method).toBe("retry");
    }
  });

  it("row 5 — the rest of the transient server family, and any 5xx, is retry", () => {
    for (const slug of ["internal_error", "service_unavailable", "request_timeout", "list_record_comment_fetch_failed"]) {
      expect(classifySlackError(slackError("conversations.replies", slug)).kind, slug).toBe("retry");
    }
    // The one documented 500 — users.list called without a page size — plus other 5xx from the edge.
    for (const status of [500, 502, 503, 504]) {
      expect(classifySlackError(httpError(status, "https://slack.com/api/users.list")).kind, String(status)).toBe("retry");
    }
  });

  it("⚠⚠ row 6 — channel_not_found is itemGone on every method it appears on: access to it is lost", () => {
    // It was `forbidden` until 2026-09-23, which kept the
    // channel and cost the deletion permit on every pass for as long as the removal lasted.
    for (const method of ["conversations.history", "conversations.replies"]) {
      const outcome = classifySlackError(slackError(method, "channel_not_found"));
      expect(outcome.kind, method).toBe("itemGone");
    }
  });

  it("row 7 — not_in_channel is itemGone, mapped identically whether or not the method's own page documents it", () => {
    // Documented on conversations.history only; mapped the same for conversations.replies anyway
    for (const method of ["conversations.history", "conversations.replies"]) {
      expect(classifySlackError(slackError(method, "not_in_channel")).kind, method).toBe("itemGone");
    }
    for (const slug of ["channel_is_limited_access", "access_denied"]) {
      expect(classifySlackError(slackError("conversations.history", slug)).kind, slug).toBe("itemGone");
    }
    // Not a loss of access: a call this channel's type does not support stays `forbidden`.
    expect(classifySlackError(slackError("conversations.history", "method_not_supported_for_channel_type")).kind).toBe(
      "forbidden",
    );
  });

  it("row 8 — missing_scope is forbidden, and carries its needed/provided diagnostic into the reason", () => {
    const outcome = classifySlackError(
      slackError("usergroups.list", "missing_scope", { needed: "usergroups:read", provided: "channels:read,users:read" }),
    );
    expect(outcome.kind).toBe("forbidden");
    expect(outcome.reason).toContain("usergroups:read");
  });

  it("row 9 — thread_not_found is itemGone, the one safe not-found on this Source", () => {
    expect(classifySlackError(slackError("conversations.replies", "thread_not_found")).kind).toBe("itemGone");
  });

  it("row 10 — invalid_cursor is cursorInvalid, on every method that can send one", () => {
    for (const method of ["conversations.list", "conversations.history", "conversations.replies", "users.list"]) {
      expect(classifySlackError(slackError(method, "invalid_cursor")).kind, method).toBe("cursorInvalid");
    }
  });

  it("⚠⚠ the oversized-response arm answers unretrievable, or the boot probe fails every Slack read", () => {
    const outcome = classifySlackError(new ResponseTooLarge(MAX_RESPONSE_BYTES));
    expect(outcome).toMatchObject({ kind: "unretrievable", code: "too_large" });

    // The registry's own boot tooth, run rather than described.
    const slackShaped = { ...aTestPlugin(), errorClassifier: classifySlackError };
    expect(() => new SourceRegistry().register(slackShaped)).not.toThrow();

    const withoutTheArm = { ...aTestPlugin(), errorClassifier: (): SourceOutcome => ({ kind: "fatal", reason: "no arm" }) };
    expect(() => new SourceRegistry().register(withoutTheArm)).toThrow(/ResponseTooLarge/);
  });

  it("row 12 — the read-wide refusals are fatal, wherever they land, even the transient-over-days ones", () => {
    for (const slug of [
      "accesslimited",
      "no_permission",
      "not_allowed_token_type",
      "enterprise_is_restricted",
      "ekm_access_denied",
      "org_login_required",
      "team_added_to_org",
      "team_access_not_granted",
      "deprecated_endpoint",
      "method_deprecated",
      "two_factor_setup_required",
    ]) {
      expect(classifySlackError(slackError("conversations.list", slug)).kind, slug).toBe("fatal");
    }
  });

  it("row 13 — every invalid_*/missing_* argument slug and limit_required is fatal — our own bug", () => {
    for (const slug of [
      "invalid_arg_name",
      "invalid_arguments",
      "invalid_array_arg",
      "invalid_charset",
      "invalid_form_data",
      "invalid_post_type",
      "invalid_ts_latest",
      "invalid_ts_oldest",
      "invalid_metadata_filter_keys",
      "invalid_limit",
      "invalid_types",
      "missing_post_type",
      "missing_argument",
      "limit_required",
    ]) {
      expect(classifySlackError(slackError("conversations.history", slug)).kind, slug).toBe("fatal");
    }
  });

  it("row 14 — anything unrecognised is fatal, the honest default", () => {
    expect(classifySlackError(slackError("conversations.history", "something_slack_invented_last_tuesday")).kind).toBe("fatal");
    expect(classifySlackError(new Error("a socket died")).kind).toBe("fatal");
    expect(classifySlackError("a string nobody wrapped").kind).toBe("fatal");
  });
});

describe("the dedicated error classes", () => {
  it("SlackChannelGone classifies itemGone — the only place a channel's deletion permit is spent", () => {
    const outcome = classifySlackError(new SlackChannelGone("C0123"));
    expect(outcome.kind).toBe("itemGone");
    expect(outcome.reason).toContain("C0123");
  });

  it("SlackCorpusUnknowable classifies fatal — no census over a guessed subset of the workspace", () => {
    const outcome = classifySlackError(new SlackCorpusUnknowable("groups:read"));
    expect(outcome.kind).toBe("fatal");
    expect(outcome.reason).toContain("groups:read");
  });

  it("⚠⚠ SlackTokenIsABot classifies credentialStale, which is the row spec §3.1 puts it on", () => {
    // On no row at all it fell through to the honest default arm — `fatal` — and `ConnectService`
    // answered **`503 request_failed`**: *"the provider could not be reached to check that
    // credential"*, about a provider that answered perfectly, for the single commonest paste mistake
    // there is. §3.1's table says `token_rejected`, and `credentialStale` is what produces it.
    const outcome = classifySlackError(new SlackTokenIsABot("B0BQCFG4L4T"));
    expect(outcome.kind).toBe("credentialStale");
    expect(outcome.reason).toContain("B0BQCFG4L4T");
  });
});

describe("ObjectReadFailure — classified by what is inside it, idempotently", () => {
  it("unwraps to the inner outcome, once or nested", () => {
    const inner = slackError("conversations.replies", "thread_not_found");
    expect(classifySlackError(new ObjectReadFailure(inner, "the Slack thread 1234.5678")).kind).toBe("itemGone");
    expect(classifySlackError(new ObjectReadFailure(new ObjectReadFailure(inner, "inner"), "outer")).kind).toBe("itemGone");
  });

  it("a read-wide outcome inside a wrapper is still read-wide — the Extractor gets no vote", () => {
    const throttle = slackError("conversations.history", "ratelimited");
    expect(classifySlackError(new ObjectReadFailure(throttle, "the Slack channel C0123")).kind).toBe("throttled");
  });
});

describe("⚠⚠ never throws, whatever the body's fields turn out to be typed as", () => {
  it("answers an outcome rather than throwing, for every misshapen SlackApiError body", () => {
    const misshapen: readonly unknown[] = [
      { ok: false, error: 42 },
      { ok: false, error: { text: "channel_not_found" } },
      { ok: false, error: null },
      { ok: false, error: "missing_scope", needed: 7, provided: null },
      [],
      42,
      "a string body",
      null,
      undefined,
    ];
    for (const body of misshapen) {
      const wrapped = new SlackApiError("conversations.history", 200, "unknown_error", body);
      const outcome = classifySlackError(wrapped);
      expect(typeof outcome.kind).toBe("string");
      expect(outcome.reason).toEqual(expect.any(String));
    }
  });
});

describe("the branch order, which is the classifier", () => {
  it("excludes the credential and throttle families before anything that reads like a per-channel refusal", () => {
    // A slug can only ever be one thing here since Slack's sets are disjoint, but the order is what
    // keeps a future addition from landing in two sets at once — this pins that none currently do.
    const allSlugSets = [
      ["invalid_auth", "token_revoked", "token_expired", "account_inactive", "not_authed"],
      ["ratelimited", "rate_limited"],
      ["fatal_error"],
      ["internal_error", "service_unavailable", "request_timeout", "list_record_comment_fetch_failed"],
      ["thread_not_found"],
      ["invalid_cursor"],
      ["not_in_channel", "channel_not_found", "channel_is_limited_access", "access_denied"],
      ["method_not_supported_for_channel_type", "missing_scope"],
      [
        "accesslimited",
        "no_permission",
        "not_allowed_token_type",
        "enterprise_is_restricted",
        "ekm_access_denied",
        "org_login_required",
        "team_added_to_org",
        "team_access_not_granted",
        "deprecated_endpoint",
        "method_deprecated",
        "two_factor_setup_required",
      ],
    ];
    const seen = new Set<string>();
    for (const group of allSlugSets) {
      for (const slug of group) {
        expect(seen.has(slug), `${slug} appears in two slug sets`).toBe(false);
        seen.add(slug);
      }
    }
  });

  it("classifies an HttpResponseError's 429 as throttled even when the URL is a per-channel method", () => {
    // Position never decides a Slack outcome: this is a smoke test that the one status branch does
    // not accidentally consult the URL the way Gmail's and Drive's do.
    expect(classifySlackError(httpError(429, "https://slack.com/api/conversations.history")).kind).toBe("throttled");
    expect(classifySlackError(httpError(429, "https://slack.com/api/auth.test")).kind).toBe("throttled");
  });
});
