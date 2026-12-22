import {
  apiErrorCodeSchema,
  dashboardAccountResponseSchema,
  dashboardConnectionsResponseSchema,
  dashboardDevicesResponseSchema,
  disconnectConnectionRequestSchema,
  errorEnvelopeSchema,
  mintSetupCodeRequestSchema,
  renameDeviceRequestSchema,
  setAnalyticsObjectionRequestSchema,
  setAnalyticsObjectionResponseSchema,
  stepUpRequiredDetailsSchema,
} from "@moat8/contract";
import { describe, expect, it } from "vitest";

/**
 * The Dashboard API's wire. These schemas are the seam. So what is worth asserting here is not that Zod works — it is the handful of places where
 * the schema is **enforcing a decision** rather than describing a field, because those are the ones
 * a future edit would loosen without noticing.
 */

/** A card as a server that predates `reading` sends it — the shape the additive default answers. */
const CONNECTION_BEFORE_READING = {
  id: "0197f0a0-0000-7000-8000-000000000001",
  source_type: "fixture",
  source_name: "Fixture",
  account_label: "ada@example.com",
  via_bastion: false,
  tariff_paused: false,
  state: "active",
  last_read_at: "2026-08-05T10:00:00.000Z",
  last_read_failed_at: null,
  file_count: 12,
};

const CONNECTION = { ...CONNECTION_BEFORE_READING, reading: false };

describe("GET /dashboard/connections", () => {
  it("parses the whole `/` screen: a ranked Vault line and the cards", () => {
    const screen = dashboardConnectionsResponseSchema.parse({
      plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: {
        line: { kind: "all_connected", connection_count: 1 },
        poll_interval_seconds: 45,
      },
      connections: [CONNECTION],
    });

    expect(screen.vault.line.kind).toBe("all_connected");
    expect(screen.connections[0]?.file_count).toBe(12);
  });

  it("carries the Source name only when exactly one Connection needs reconnecting", () => {
    const named = dashboardConnectionsResponseSchema.parse({
      plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: {
        line: { kind: "needs_reconnect", connection_count: 5, needs_reconnect_count: 1, source_name: "Jira" },
        poll_interval_seconds: 45,
      },
      connections: [],
    });
    const unnamed = dashboardConnectionsResponseSchema.parse({
      plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: {
        line: { kind: "needs_reconnect", connection_count: 5, needs_reconnect_count: 2, source_name: null },
        poll_interval_seconds: 45,
      },
      connections: [],
    });

    expect(named.vault.line).toMatchObject({ source_name: "Jira" });
    expect(unnamed.vault.line).toMatchObject({ source_name: null });
  });

  it("gives the cold line no numbers to render [spec §1.3 variant 2]", () => {
    const line = dashboardConnectionsResponseSchema.parse({
      plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold", connection_count: 5 }, poll_interval_seconds: 45 },
      connections: [],
    }).vault.line;

    // With nothing collecting, a count is not evidence — the extra key is dropped rather than
    // reaching a screen that could print it.
    expect(line).toEqual({ kind: "cold" });
  });

  it("refuses `disconnected` as a state, because a disconnected Connection has no card [spec §1.1]", () => {
    const parsed = dashboardConnectionsResponseSchema.safeParse({
      plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 },
      connections: [{ ...CONNECTION, state: "disconnected" }],
    });

    expect(parsed.success).toBe(false);
  });

  it("says a read is in flight, and a body that predates the field says it is not", () => {
    const running = dashboardConnectionsResponseSchema.parse({
      plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 },
      connections: [{ ...CONNECTION, reading: true }],
    }).connections[0];

    // The additive half, which is what lets `apps/api` and `apps/web` land this on either side of
    // one wave: an older server sends no `reading`, and the SPA gets "nothing is happening"
    // rather than a parse failure that takes the whole screen.
    const legacy = dashboardConnectionsResponseSchema.parse({
      plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 },
      connections: [CONNECTION_BEFORE_READING],
    }).connections[0];

    expect(running?.reading).toBe(true);
    expect(legacy?.reading).toBe(false);
  });

  it("has no field for anything spec §1.1 refuses to say", () => {
    const connection = dashboardConnectionsResponseSchema.parse({
      plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 },
      connections: [{ ...CONNECTION, last_refresh_error: "ECONNRESET", manifest_version: "v9" }],
    }).connections[0];

    // Not merely unread: stripped, so a server that starts sending one cannot have it rendered.
    expect(connection).not.toHaveProperty("last_refresh_error");
    expect(connection).not.toHaveProperty("manifest_version");
  });
});

describe("POST /dashboard/connections/:id/disconnect", () => {
  it("takes an empty body and refuses `keep_files` [spec §7.6]", () => {
    expect(disconnectConnectionRequestSchema.safeParse({}).success).toBe(true);
    // Disconnecting deletes the exported files — always. The flag is not a default that was set to
    // `false`; it is a choice this surface does not offer, and sending it is a request we cannot
    // honour rather than one we quietly reinterpret.
    expect(disconnectConnectionRequestSchema.safeParse({ keep_files: true }).success).toBe(false);
  });
});

describe("GET /dashboard/devices", () => {
  it("parses devices and pending Setup codes, and carries no code and no token hash", () => {
    const screen = dashboardDevicesResponseSchema.parse({
      devices: [
        {
          id: "0197f0a0-0000-7000-8000-000000000002",
          kind: "standard",
          application: null,
          name: "ada-macbook",
          sources: "all",
          last_seen_at: "2026-08-05T09:59:00.000Z",
          revoked_at: null,
          file_filters: null,
          created_at: "2026-08-01T09:00:00.000Z",
          last_pulse_at: null,
          files_confirmed_at: "2026-08-05T10:00:00.000Z",
          client_name: "ada-macbook · CLI",
          client_version: "1.2.3",
          client_kind: null,
          scope_edit_supported: false,
          platform: "darwin",
          ip: "203.0.113.7",
          token_sha256: "deadbeef",
        },
      ],
      setup_codes: [
        {
          id: "0197f0a0-0000-7000-8000-000000000003",
          kind: "standard",
          application: null,
          sources: ["0197f0a0-0000-7000-8000-000000000001"],
          expires_in_seconds: 3600,
          file_filters: null,
          device_name: null,
          code: "ABCD-EFGH-IJKL",
        },
      ],
    });

    expect(screen.devices[0]).not.toHaveProperty("token_sha256");
    // When files last reached its disk: a time, and the only delivery fact this read carries.
    expect(screen.devices[0]?.files_confirmed_at).toBe("2026-08-05T10:00:00.000Z");
    expect(dashboardDevicesResponseSchema.safeParse({ devices: [{ ...screen.devices[0], files_confirmed_at: undefined }], setup_codes: [] }).success).toBe(false);
    // Only `code_sha256` is stored, so the row offers *Cancel* and never *Show again*.
    expect(screen.setup_codes[0]).not.toHaveProperty("code");
  });
});

describe("a Device's scope", () => {
  it("is the wildcard or a non-empty list of Connection ids — empty, unknown and mixed deny", () => {
    expect(mintSetupCodeRequestSchema.safeParse({ device_name: "laptop", sources: "all" }).success).toBe(true);
    expect(
      mintSetupCodeRequestSchema.safeParse({ device_name: "laptop", sources: ["0197f0a0-0000-7000-8000-000000000001"] }).success,
    ).toBe(true);
    // "no Sources" is not "every Source".
    expect(mintSetupCodeRequestSchema.safeParse({ device_name: "laptop", sources: [] }).success).toBe(false);
    // An id we cannot resolve is not a permission.
    expect(mintSetupCodeRequestSchema.safeParse({ device_name: "laptop", sources: ["gmail"] }).success).toBe(false);
    // Mixed: neither reading of it is safe to guess.
    expect(
      mintSetupCodeRequestSchema.safeParse({ device_name: "laptop", sources: ["all", "0197f0a0-0000-7000-8000-000000000001"] }).success,
    ).toBe(false);
    // No default: "all" is a decision a person writes down, not one a missing field makes.
    expect(mintSetupCodeRequestSchema.safeParse({ device_name: "laptop" }).success).toBe(false);
  });
});

describe("a Device's name at mint", () => {
  it("is optional, with non-blank names trimmed, whitespace-collapsed and 1–80 characters", () => {
    const parse = (device_name: unknown) => mintSetupCodeRequestSchema.safeParse({ device_name, sources: "all" });
    expect(parse("  Build \t  server ").data?.device_name).toBe("Build server");
    expect(parse("x".repeat(80)).success).toBe(true);
    expect(parse("x".repeat(81)).success).toBe(false);
    for (const empty of [undefined, "", " \t\n "]) {
      expect(parse(empty).success).toBe(true);
      expect(parse(empty).data?.device_name).toBeUndefined();
    }
    expect(mintSetupCodeRequestSchema.parse({ sources: "all" })).toEqual({ sources: "all" });
    for (const invalid of [null, 42, {}]) expect(parse(invalid).success).toBe(false);
    expect(renameDeviceRequestSchema.safeParse({ name: "   " }).success).toBe(false);
    expect(renameDeviceRequestSchema.safeParse({}).success).toBe(false);
  });
});

describe("GET /dashboard/account", () => {
  it("carries the email, when the Account was created, and whether it objects to analytics", () => {
    const account = dashboardAccountResponseSchema.parse({
      email: "ada@example.com",
      connected_since: "2026-01-02T03:04:05.000Z",
      analytics_objected_at: null,
      plan_choice_completed_at: null,
    });

    expect(account).toEqual({
      email: "ada@example.com",
      connected_since: "2026-01-02T03:04:05.000Z",
      analytics_objected_at: null,
      plan_choice_completed_at: null,
    });
  });

  it("does not let an answer leave out the objection — the switch would read as on", () => {
    expect(() =>
      dashboardAccountResponseSchema.parse({ email: "ada@example.com", connected_since: "2026-01-02T03:04:05.000Z" }),
    ).toThrow();
  });
});

describe("PUT /dashboard/account/analytics", () => {
  it("takes a boolean and nothing that only looks like one", () => {
    expect(setAnalyticsObjectionRequestSchema.parse({ objected: true })).toEqual({ objected: true });
    expect(() => setAnalyticsObjectionRequestSchema.parse({ objected: "true" })).toThrow();
    expect(() => setAnalyticsObjectionRequestSchema.parse({})).toThrow();
  });

  it("answers with the stored time, or null once withdrawn", () => {
    expect(setAnalyticsObjectionResponseSchema.parse({ analytics_objected_at: "2026-10-07T10:00:00.000Z" })).toEqual({
      analytics_objected_at: "2026-10-07T10:00:00.000Z",
    });
    expect(setAnalyticsObjectionResponseSchema.parse({ analytics_objected_at: null })).toEqual({
      analytics_objected_at: null,
    });
  });
});

describe("the error envelope", () => {
  it("carries `step_up_required` as a member, so the SPA branches on `error` not on `details`", () => {
    const envelope = errorEnvelopeSchema.parse({
      error: "step_up_required",
      message: "Recent authentication is required for this operation",
      details: { step_up_path: "/api/auth/google/step-up", reauthenticated_within_ms: 3_600_000 },
    });

    expect(apiErrorCodeSchema.options).toContain("step_up_required");
    expect(stepUpRequiredDetailsSchema.parse(envelope.details).step_up_path).toBe("/api/auth/google/step-up");
  });

  it("is closed: a code nobody declared does not parse", () => {
    expect(errorEnvelopeSchema.safeParse({ error: "teapot", message: "no" }).success).toBe(false);
  });
});
