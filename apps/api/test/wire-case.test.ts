import {
  authSessionResponseSchema,
  dashboardAccountResponseSchema,
  dashboardConnectionsResponseSchema,
  dashboardDevicesResponseSchema,
  terminateAllSessionsResponseSchema,
} from "@moat8/contract";
import { describe, expect, it } from "vitest";
import { toCamelCase, toSnakeCase } from "../src/platform/http/wire-case.js";

/**
 * `toCamelCase`/`toSnakeCase` are the entire camelCase↔snake_case mechanism  — everything else in `platform/http` is Nest plumbing that
 * calls one of these, once, at the edge. Tested here as pure functions, deliberately without a
 * Nest app: `contract-wiring.test.ts` proves the same mechanism wired into a real HTTP round
 * trip.
 */

describe("toCamelCase", () => {
  it("converts snake_case keys to camelCase, recursively through objects and arrays", () => {
    const wire = {
      first_name: "Ada",
      is_active: true,
      contact_info: { home_address: "1 Infinite Loop", zip_code: "95014" },
      recent_logins: [{ ip_address: "127.0.0.1" }, { ip_address: "::1" }],
    };

    expect(toCamelCase(wire)).toEqual({
      firstName: "Ada",
      isActive: true,
      contactInfo: { homeAddress: "1 Infinite Loop", zipCode: "95014" },
      recentLogins: [{ ipAddress: "127.0.0.1" }, { ipAddress: "::1" }],
    });
  });

  it("leaves primitives, null and already-camel keys alone", () => {
    expect(toCamelCase("a string")).toBe("a string");
    expect(toCamelCase(42)).toBe(42);
    expect(toCamelCase(null)).toBeNull();
    expect(toCamelCase({ alreadyCamel: 1 })).toEqual({ alreadyCamel: 1 });
  });
});

describe("toSnakeCase", () => {
  it("converts camelCase keys to snake_case, recursively through objects and arrays", () => {
    const internal = {
      firstName: "Ada",
      isActive: true,
      contactInfo: { homeAddress: "1 Infinite Loop", zipCode: "95014" },
      recentLogins: [{ ipAddress: "127.0.0.1" }, { ipAddress: "::1" }],
    };

    expect(toSnakeCase(internal)).toEqual({
      first_name: "Ada",
      is_active: true,
      contact_info: { home_address: "1 Infinite Loop", zip_code: "95014" },
      recent_logins: [{ ip_address: "127.0.0.1" }, { ip_address: "::1" }],
    });
  });
});

describe("round trip", () => {
  it("toSnakeCase(toCamelCase(wire)) is the identity for a wire-shaped payload", () => {
    const wire = { manifest_version: "abc", next_cursor: null, connections_total: 3 };

    expect(toSnakeCase(toCamelCase(wire))).toEqual(wire);
  });

  /**
   * **Every Dashboard API field name survives the edge**.
   *
   * The schemas in `@moat8/contract` describe the `snake_case` wire; a handler returns camelCase and
   * `CamelCaseToSnakeCaseInterceptor` produces the wire from it. That only works while every field
   * name maps both ways without loss — a name carrying a digit or an acronym (`sha256`, `httpStatus`)
   * would not, and the failure mode is a *missing field on a screen*, discovered by a person rather
   * than by a test. So the payloads below are parsed by the real schemas and pushed through the real
   * conversion: adding a field that cannot round-trip fails here, at the moment it is added.
   *
   * `/api/auth/*` is in the list for the same reason it is in `packages/contract`: it is not the
   * Dashboard API, but it is served through the same interceptor and `apps/web` parses it with the
   * same verbatim schemas.
   */
  it("is the identity for every browser-facing response the contract declares", () => {
    const connections = dashboardConnectionsResponseSchema.parse({
      plan: {plan: "free", connection_limit: 3, connection_usage: 2, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"},
      vault: {
        line: { kind: "needs_reconnect", connection_count: 2, needs_reconnect_count: 1, source_name: "Jira" },
        poll_interval_seconds: 45,
      },
      connections: [
        {
          id: "0197f0a0-0000-7000-8000-000000000001",
          source_type: "fixture",
          source_name: "Fixture",
          account_label: "ada@example.com",
          via_bastion: false,
          tariff_paused: false,
          state: "needs_reconnect",
          last_read_at: "2026-08-05T10:00:00.000Z",
          last_read_failed_at: "2026-08-05T10:05:00.000Z",
          file_count: 12,
          // One word, no acronym and no digit — it round-trips, which is the whole of what this
          // file asks of a new field.
          reading: true,
        },
      ],
    });
    const devices = dashboardDevicesResponseSchema.parse({
      devices: [
        {
          id: "0197f0a0-0000-7000-8000-000000000002",
          kind: "standard",
          application: null,
          name: "ada-macbook",
          sources: ["0197f0a0-0000-7000-8000-000000000001"],
          last_seen_at: null,
          revoked_at: null,
          file_filters: null,
          created_at: "2026-08-01T09:00:00.000Z",
          last_pulse_at: null,
          files_confirmed_at: "2026-08-05T10:00:00.000Z",
          client_name: "ada-macbook · CLI",
          client_version: "1.2.3",
          client_kind: null,
          scope_edit_supported: false,
          data_deletion_supported: false,
          data_deletion_requested_at: null,
          platform: "darwin",
          ip: "203.0.113.7",
        },
      ],
      setup_codes: [
        {
          id: "0197f0a0-0000-7000-8000-000000000003",
          kind: "standard",
          application: null,
          sources: "all",
          expires_in_seconds: 3600,
          file_filters: null,
          device_name: "Build server",
        },
      ],
    });
    const account = dashboardAccountResponseSchema.parse({
      email: "ada@example.com",
      connected_since: "2026-01-02T03:04:05.000Z",
      analytics_objected_at: "2026-10-07T10:00:00.000Z",
      plan_choice_completed_at: null,
    });
    const authSession = authSessionResponseSchema.parse({
      account_id: "0197f0a0-0000-7000-8000-000000000004",
      vault_id: "0197f0a0-0000-7000-8000-000000000005",
      expires_at: "2026-08-12T03:04:05.000Z",
    });
    const terminated = terminateAllSessionsResponseSchema.parse({ terminated_sessions: 2 });

    for (const response of [connections, devices, account, authSession, terminated]) {
      expect(toSnakeCase(toCamelCase(response))).toEqual(response);
    }
  });

  it("leaves enum values alone, which is why the wire's are authored in snake_case", () => {
    // The mechanism maps *keys*. `needs_reconnect` survives because it was written that way in
    // `packages/contract`, not because anything converted it.
    const wire = { state: "needs_reconnect", line: { kind: "all_connected" }, sources: "all" };

    expect(toSnakeCase(toCamelCase(wire))).toEqual(wire);
  });
});
