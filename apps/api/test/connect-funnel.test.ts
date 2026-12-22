import { connectFailureReasonSchema, connectionRefusalReasonSchema } from "@moat8/contract";
import { describe, expect, it } from "vitest";
import { captureConnect, connectFailureOf } from "../src/modules/connections/connect-funnel.js";
import type { AnalyticsService, AnalyticsSubject } from "../src/platform/analytics/analytics.js";
import type { DbExecutor } from "../src/platform/db/database.js";
import { vaultScopeForTest } from "../src/platform/db/scope/vault-scope.testing.js";

/**
 * **The connect funnel's own rules, with no database**: which
 * contract code is which of the nine `reason`s, and that a sender that throws or never settles cannot
 * reach the connect that called it. Where each event fires is `integration/connect-path.test.ts`'s.
 */

/** The spec's table, written out code by code so the test reads against it line for line. */
const REASONS: Record<string, string | undefined> = {
  denied: "user_denied",
  link_expired: "link_invalid",
  wrong_browser: "link_invalid",
  token_rejected: "credential_rejected",
  login_rejected: "credential_rejected",
  oauth_client_rejected: "credential_rejected",
  ssh_key_refused: "credential_rejected",
  insufficient_scopes: "insufficient_permissions",
  token_missing_scopes: "insufficient_permissions",
  nothing_readable: "insufficient_permissions",
  database_not_allowed: "insufficient_permissions",
  login_not_allowed: "insufficient_permissions",
  different_account: "account_conflict",
  already_connected: "account_conflict",
  connected_in_another_vault: "account_conflict",
  host_refused: "unreachable",
  host_not_found: "unreachable",
  host_unreachable: "unreachable",
  tls_unavailable: "unreachable",
  tls_untrusted: "unreachable",
  tls_name_mismatch: "unreachable",
  ssh_unreachable: "unreachable",
  ssh_penalised: "unreachable",
  ssh_forward_denied: "unreachable",
  ssh_target_unreachable: "unreachable",
  database_not_found: "unreachable",
  server_too_old: "unreachable",
  login_timed_out: "unreachable",
  login_refused_by_pooler: "unreachable",
  provider_error: "provider_error",
  source_not_available: "invalid_request",
  connection_tariff_paused: "invalid_request",
  connection_limit_reached: "invalid_request",
  wrong_connect_path: "invalid_request",
  invalid_transition: "invalid_request",
  name_not_allowed: "invalid_request",
  name_required: "invalid_request",
  not_repairable: "invalid_request",
  // Questions put to the person, not refusals: the repeat carries the answer.
  ssh_host_key_unconfirmed: undefined,
  webhook_in_use_requires_confirmation: undefined,
  horizon_narrowing_requires_confirmation: undefined,
};

interface Captured {
  readonly accountId: string;
  readonly event: string;
  readonly properties: Readonly<Record<string, string | boolean>>;
}

/** The `refusingMailer()` shape: a stand-in for the sender, handed in where the real one would be. */
function recordingAnalytics(captured: Captured[]): AnalyticsService {
  return {
    capture: (event: string, subject: AnalyticsSubject, properties: Readonly<Record<string, string | boolean>>) => {
      captured.push({ accountId: subject === "anonymous" ? "anonymous" : subject.accountId, event, properties });
    },
  } as unknown as AnalyticsService;
}

/** No lookup is expected when the Account is already known; a call here would be a bug. */
const NO_DATABASE = {} as DbExecutor;
const SOURCE = { sourceType: "notion", experimental: false };

describe("connectFailureOf", () => {
  it("maps every contract code the spec's way, and the table leaves none out", () => {
    const codes = [...new Set([...connectFailureReasonSchema.options, ...connectionRefusalReasonSchema.options])];
    expect(codes.toSorted()).toEqual(Object.keys(REASONS).toSorted());
    for (const code of codes) {
      const expected = REASONS[code];
      expect(connectFailureOf(code), code).toEqual(expected === undefined ? undefined : { reason: expected, detail: code });
    }
  });
});

describe("captureConnect", () => {
  it("sends the Account as distinct_id, the Source's type and mark and the purpose, and nothing else", () => {
    const captured: Captured[] = [];
    const source = { sourceType: "slab", experimental: true };

    captureConnect(recordingAnalytics(captured), NO_DATABASE, "account-1", source, "connect_started", "connect");
    captureConnect(recordingAnalytics(captured), NO_DATABASE, "account-1", source, "connect_started", "reauthorize");

    expect(captured).toEqual([
      {
        accountId: "account-1",
        event: "connect_started",
        properties: { source_type: "slab", experimental: true, purpose: "connect" },
      },
      {
        accountId: "account-1",
        event: "connect_started",
        properties: { source_type: "slab", experimental: true, purpose: "reauthorize" },
      },
    ]);
  });

  it("carries a failure's reason and detail", () => {
    const captured: Captured[] = [];

    captureConnect(recordingAnalytics(captured), NO_DATABASE, "account-1", SOURCE, "connect_failed", "connect", {
      reason: "abandoned",
      detail: "none",
    });

    expect(captured[0]?.properties).toEqual({
      source_type: "notion",
      experimental: false,
      purpose: "connect",
      reason: "abandoned",
      detail: "none",
    });
  });

  it("never lets a sender that throws reach the connect", () => {
    const throwing = {
      capture: () => {
        throw new Error("the sender broke its promise");
      },
    } as unknown as AnalyticsService;

    expect(() => captureConnect(throwing, NO_DATABASE, "account-1", SOURCE, "connect_succeeded", "connect")).not.toThrow();
  });

  it("returns before a sender that never settles does", () => {
    const hanging = { capture: () => new Promise(() => undefined) } as unknown as AnalyticsService;

    expect(captureConnect(hanging, NO_DATABASE, "account-1", SOURCE, "connect_succeeded", "connect")).toBeUndefined();
  });

  it("never lets a failed Account lookup reach the connect", async () => {
    const captured: Captured[] = [];
    const broken = {
      select: () => {
        throw new Error("the database is gone");
      },
    } as unknown as DbExecutor;

    expect(() =>
      captureConnect(recordingAnalytics(captured), broken, vaultScopeForTest(), SOURCE, "connect_succeeded", "connect"),
    ).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(captured).toEqual([]);
  });
});
