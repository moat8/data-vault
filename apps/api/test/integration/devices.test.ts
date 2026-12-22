import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { MIGRATIONS_FOLDER } from "../../src/platform/db/migrate.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestAccount } from "../support/account-fixture.js";
import type { TestAccountFixture } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { registeredRoutes, routeLabel } from "../support/route-table.js";
import { createMoat8V1Backend } from "@moat8/client-core";
import { dashboardDevicesResponseSchema } from "@moat8/contract";
import {
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  type TestApi,
  bootApi,
  getAsBrowser,
  postAsBrowser,
} from "../support/sign-in.js";

// Synthetic verified build facts only; no production environment flag or reporting bypass.
const buildFacts = vi.hoisted(() => ({
  cli: { production: null as string | null, dev: null as string | null },
  desktop: { production: null as string | null, dev: null as string | null },
}));
vi.mock("../../src/modules/identity/scope-edit-builds.js", () => ({ VERIFIED_SCOPE_EDIT_BUILDS: buildFacts }));

/**
 * **Setup codes, Devices, redeem, revocation and the bearer guard**, against real Postgres and the real api entrypoint.
 *
 * Every row here is created the way a stranger would create it — sign in, mint, redeem — because
 * that is the only way rows are allowed to appear. There is no insert in this file.
 */

describeIntegration("devices and setup codes", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  });

  afterEach(() => {
    for (const product of Object.values(buildFacts)) { product.production = null; product.dev = null; }
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  let nextIdentity = 0;
  function enrol(overrides: Partial<Parameters<typeof createTestAccount>[0]> = {}): Promise<TestAccountFixture> {
    nextIdentity += 1;
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `google-sub-devices-${nextIdentity}`, email: `person${nextIdentity}@example.com` },
      ...overrides,
    });
  }

  async function listed(fixture: TestAccountFixture) {
    const response = await getAsBrowser(api, "/api/dashboard/devices", fixture.browser);
    return dashboardDevicesResponseSchema.parse(await response.json());
  }

  async function mint(fixture: TestAccountFixture, sources: unknown = "all"): Promise<Response> {
    return await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources });
  }

  function redeem(code: string, deviceName = "second laptop"): Promise<Response> {
    return fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device_name: deviceName }),
    });
  }

  async function mintedCode(fixture: TestAccountFixture, sources: unknown = "all"): Promise<string> {
    const response = await mint(fixture, sources);
    expect(response.status).toBe(201);
    return ((await response.json()) as { code: string }).code;
  }

  /** The twelve characters inside `M8-XXXX-XXXX-XXXX` — what was actually hashed. */
  function canonicalPart(displayed: string): string {
    return displayed.replace(/^M8-/, "").replaceAll("-", "");
  }

  describe("remote local-data deletion", () => {
    it("rejects old clients without revoking, and atomically revokes a capable Device with a cleanup-only refusal", async () => {
      const fixture = await enrol();
      const old = await postAsBrowser(api, `/api/dashboard/devices/${fixture.deviceId}/revoke`, fixture.browser, {delete_data: true});
      expect(old.status).toBe(409);
      expect((await listed(fixture)).devices.find(d => d.id === fixture.deviceId)?.revoked_at).toBeNull();
      const factory = createMoat8V1Backend({baseUrl: api.baseUrl});
      const enrollment = await factory.enroll(await mintedCode(fixture), {id: "cleanup-client", name: "Capable", kind: "desktop", version: "1.0.0", platform: "darwin"});
      const id = (await listed(fixture)).devices.find(d => d.id !== fixture.deviceId)!.id;
      expect((await listed(fixture)).devices.find(d => d.id === id)?.data_deletion_supported).toBe(true);
      const other = await enrol();
      expect((await postAsBrowser(api, `/api/dashboard/devices/${id}/revoke`, other.browser, {delete_data: true})).status).toBe(404);
      const revoke = () => postAsBrowser(api, `/api/dashboard/devices/${id}/revoke`, fixture.browser, {delete_data: true});
      expect((await revoke()).status).toBe(200);
      const requested = (await listed(fixture)).devices.find(d => d.id === id)!;
      expect(requested.revoked_at).not.toBeNull();
      expect(requested.data_deletion_requested_at).not.toBeNull();
      expect((await revoke()).status).toBe(200);
      for (const path of ["manifest", "instructions"]) {
        const response = await fetch(`${api.baseUrl}/api/device/${path}`, {headers: {authorization: `Bearer ${enrollment.deviceToken}`, "x-moat8-client-data-deletion": "1"}});
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({error: "device_cleanup_required"});
      }
      const legacy = await fetch(`${api.baseUrl}/api/device/manifest`, {headers: {authorization: `Bearer ${enrollment.deviceToken}`}});
      expect(legacy.status).toBe(401);
      expect(await legacy.json()).toMatchObject({error: "unauthorized"});
      expect((await listed(fixture)).devices.find(d => d.id === fixture.deviceId)?.revoked_at).toBeNull();
    });

    it("validates the destructive flag instead of coercing strings", async () => {
      const fixture = await enrol();
      expect((await postAsBrowser(api, `/api/dashboard/devices/${fixture.deviceId}/revoke`, fixture.browser, {delete_data: "true"})).status).toBe(400);
      expect((await listed(fixture)).devices.find(d => d.id === fixture.deviceId)?.revoked_at).toBeNull();
    });
  });

  // ── Minting ────────────────────────────────────────────────────────────────────────────────────

  describe("minting a Setup code", () => {
    it("answers a grouped, M8-prefixed code and a 24-hour expiry, and stores only its hash", async () => {
      const fixture = await enrol();

      const response = await mint(fixture);
      const body = (await response.json()) as { code: string; expires_at: string; sources: string };

      expect(response.status).toBe(201);
      // The display form the Owner reads off the screen — prefix, then twelve characters in three
      // groups of four. Twelve is still what was hashed; the four extra characters never were.
      expect(body.code).toMatch(/^M8-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      expect(body.sources).toBe("all");
      const ttlMs = new Date(body.expires_at).getTime() - Date.now();
      expect(ttlMs).toBeGreaterThan(23.9 * 60 * 60 * 1000);
      expect(ttlMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000);

      // Hash only at rest: the row cannot be turned back into something typeable.
      const { rows } = await schema.query<{ code_sha256: string }>(
        "select code_sha256 from setup_codes where redeemed_at is null",
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.code_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(rows[0]?.code_sha256).not.toContain(body.code);
    });

    it("uses an alphabet with no lookalike characters — a code is read aloud and typed", async () => {
      const fixture = await enrol();

      const codes = [await mintedCode(fixture), await mintedCode(fixture), await mintedCode(fixture)];

      for (const code of codes) {
        // The random twelve, with the fixed decoration taken off — the prefix is not drawn from the
        // alphabet's guarantees and would make this assertion weaker than it looks if left in.
        expect(canonicalPart(code)).toHaveLength(12);
        expect(canonicalPart(code)).not.toMatch(/[ILOU01]/);
      }
      expect(new Set(codes).size).toBe(codes.length);
    });

    it("refuses an empty, an unknown or a mixed Source list at the door", async () => {
      const fixture = await enrol();

      expect((await mint(fixture, [])).status).toBe(400);
      expect((await mint(fixture, ["gmail"])).status).toBe(400);
      expect((await mint(fixture, ["all", fixture.scope.vaultId])).status).toBe(400);
      expect((await mint(fixture, { sources: "all", actions: ["manifest:read"] })).status).toBe(400);
    });
  });

  // ── Naming and details  ────────────────────────────────────────────

  describe("a Device named at mint, and its details", () => {
    it("refuses a mint with a too-long or non-string name", async () => {
      const fixture = await enrol();
      const post = (body: unknown) => postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, body);

      expect((await post({ device_name: "x".repeat(81), sources: "all" })).status).toBe(400);
      expect((await post({ device_name: 123, sources: "all" })).status).toBe(400);
      expect((await post({ device_name: null, sources: "all" })).status).toBe(400);
    });

    it.each([undefined, "", " \t\n "])("uses the client's name when minted with %j", async (deviceName) => {
      const fixture = await enrol();
      const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, {
        ...(deviceName === undefined ? {} : { device_name: deviceName }),
        sources: "all",
      });
      expect(minted.status).toBe(201);
      const { code } = (await minted.json()) as { code: string };
      expect((await listed(fixture)).setup_codes[0]?.device_name).toBeNull();

      expect((await redeem(code, "laptop · CLI")).status).toBe(200);
      expect((await listed(fixture)).devices.map((device) => device.name)).toContain("laptop · CLI");
    });

    it("names the Device from the code, normalised, whatever the client calls itself", async () => {
      const fixture = await enrol();
      const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, {
        device_name: "  Build   server ",
        sources: "all",
      });
      const { code } = (await minted.json()) as { code: string };
      expect((await listed(fixture)).setup_codes[0]?.device_name).toBe("Build server");

      expect((await redeem(code, "ci-01 · CLI")).status).toBe(200);

      const names = (await listed(fixture)).devices.map((device) => device.name);
      expect(names).toContain("Build server");
      expect(names).not.toContain("ci-01 · CLI");
    });

    it("falls back to the client's name for a code minted before names existed", async () => {
      const fixture = await enrol();
      const code = await mintedCode(fixture);
      await schema.query("update setup_codes set device_name = null where redeemed_at is null");

      expect((await redeem(code, "old laptop · CLI")).status).toBe(200);

      expect((await listed(fixture)).devices.map((device) => device.name)).toContain("old laptop · CLI");
    });

    it("records what the client reports, and where from, at redeem and on its requests", async () => {
      const fixture = await enrol();
      const code = await mintedCode(fixture);
      const response = await fetch(`${api.baseUrl}/api/device/redeem`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-moat8-client-name": "laptop · CLI",
          "x-moat8-client-version": "1.2.3",
          "x-moat8-client-kind": "cli",
          "x-moat8-client-platform": "darwin",
          // The test client is on loopback, a trusted hop, so this is the caller's address.
          "x-forwarded-for": "203.0.113.7",
        },
        body: JSON.stringify({ code, device_name: "laptop · CLI" }),
      });
      expect(response.status).toBe(200);

      const fresh = (await listed(fixture)).devices.find((device) => device.name === "Test device");
      expect(fresh).toMatchObject({
        client_name: "laptop · CLI",
        client_version: "1.2.3",
        client_kind: "cli",
        scope_edit_supported: false,
        platform: "darwin",
        ip: "203.0.113.7",
        last_pulse_at: null,
      });
      expect(fresh?.created_at).toEqual(expect.any(String));

      // The fixture's own Device has not been seen yet: its first request writes the report, its
      // pulse the pulse stamp.
      const pulse = await fixture.client.post("/api/device/pulse", { manifest_version: null }, {
        headers: { "x-moat8-client-name": "desk · desktop", "x-moat8-client-platform": "win32", "x-moat8-client-kind": "desktop" },
      });
      expect(pulse.status).toBe(200);

      const own = (await listed(fixture)).devices.find((device) => device.id === fixture.deviceId);
      expect(own).toMatchObject({ client_name: "desk · desktop", platform: "win32", client_kind: "desktop", scope_edit_supported: false });
      expect(own?.client_version).toEqual(expect.any(String));
      expect(own?.ip).not.toMatch(/^::ffff:/);
      expect(own?.last_pulse_at).not.toBeNull();
      expect(own?.last_seen_at).not.toBeNull();

      expect((await fixture.client.post("/api/device/pulse", { manifest_version: null }, {
        headers: { "x-moat8-client-kind": "cli" },
      })).status).toBe(200);
      expect((await listed(fixture)).devices.find((device) => device.id === fixture.deviceId)?.client_kind).toBe("desktop");

      // "Last known", not "last reported": a later request with none of the x-moat8-client-*
      // headers must not null out what an earlier one said. Backdate past the throttle so this
      // request's authentication actually writes again.
      await schema.query("update devices set last_seen_at = now() - interval '2 minutes' where id = $1", [
        fixture.deviceId,
      ]);
      const bare = await fetch(`${api.baseUrl}/api/device/pulse`, {
        method: "POST",
        headers: { authorization: `Bearer ${fixture.accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ manifest_version: null }),
      });
      expect(bare.status).toBe(200);

      const afterBare = (await listed(fixture)).devices.find((device) => device.id === fixture.deviceId);
      expect(afterBare).toMatchObject({
        client_name: own?.client_name,
        client_version: own?.client_version,
        client_kind: "desktop",
        platform: own?.platform,
        ip: own?.ip,
      });
    });
  });

  describe("scope-edit compatibility from last-known client reports", () => {
    it("adds unknown client kind without changing existing identities, scope, filters or revocation", async () => {
      const source = "019fcd00-0000-7000-8000-0000000c0001";
      const live = await enrol({ sources: [source], deviceName: "looks like desktop but is unknown" });
      const off = await enrol();
      await schema.query("update devices set file_filters = $1::jsonb where id = $2", [
        JSON.stringify({ [source]: { include: ["kept"], exclude: ["private"] } }), live.deviceId,
      ]);
      expect((await off.client.post("/api/device/revoke")).status).toBe(200);
      const migration = readFileSync(join(MIGRATIONS_FOLDER, "0063_device_client_kind.sql"), "utf8");
      await schema.db.transaction(async (tx) => {
        // Recreate just the pre-migration column shape; all fixture rows were enrolled through HTTP.
        await tx.execute(sql`alter table devices drop column client_kind`);
        const before = await tx.execute(sql`select jsonb_agg(to_jsonb(d) order by d.id) as rows from devices d`);
        await tx.execute(sql.raw(migration));
        const after = await tx.execute(sql`select jsonb_agg(to_jsonb(d) - 'client_kind' order by d.id) as rows from devices d`);
        expect(after.rows).toEqual(before.rows);
      });
      expect((await listed(live)).devices[0]).toMatchObject({
        id: live.deviceId, client_kind: null, scope_edit_supported: false, sources: [source],
        file_filters: { [source]: { include: ["kept"], exclude: ["private"] } }, revoked_at: null,
      });
      expect((await live.client.get("/api/device/manifest")).status).toBe(200);
      expect((await off.client.get("/api/device/manifest")).status).toBe(401);
    });

    it.each(["cli", "desktop"] as const)("persists the real %s adapter's enrollment and later report", async (kind) => {
      const fixture = await enrol();
      buildFacts[kind].production = "7.2.0";
      const factory = createMoat8V1Backend({ baseUrl: api.baseUrl });
      const client = { id: "reporting-install", name: "arbitrary computer name", platform: "test", kind, version: "7.2.0" };
      const enrolled = await factory.enroll(await mintedCode(fixture), client);
      const reported = async () => (await listed(fixture)).devices.find((device) => device.name === "Test device");
      expect(await reported()).toMatchObject({ kind: "standard", client_kind: kind, client_version: "7.2.0", scope_edit_supported: true });

      const backend = factory.connect({ baseUrl: api.baseUrl, token: enrolled.deviceToken, vaultId: enrolled.vaultId, client: { ...client, version: "7.1.9" } });
      await backend.pulse({ manifestVersion: null });
      expect(await reported()).toMatchObject({ client_kind: kind, client_version: "7.1.9", scope_edit_supported: false });
      expect((await backend.fetchManifest({})).items).toEqual([]);
    });

    it("separates verified products and production/dev boundaries and fails closed on malformed reports", async () => {
      const fixture = await enrol();
      buildFacts.cli.production = "7.2.0";
      buildFacts.cli.dev = "7.2.0-dev.100";
      buildFacts.desktop.production = "8.0.0";
      // Desktop dev deliberately unverified, even if CLI dev is known.
      const cases: readonly [string | undefined, string | undefined, boolean][] = [
        [undefined, undefined, false], ["cli", undefined, false],
        ["cli", "7.1.9", false], ["cli", "7.2.0", true], ["cli", "7.2.1", true],
        ["cli", "7.2.0-dev.99", false], ["cli", "7.2.0-dev.100", true], ["cli", "7.2.0-dev.101", true],
        ["cli", "7.1.9-dev.999", false], ["cli", "7.3.0-dev.1", true],
        ["desktop", "7.2.0", false], ["desktop", "8.0.0", true], ["desktop", "8.0.0-dev.9999", false],
        ["desktop", "99.0.0-dev.1", false], ["cli", "v7.2.0", false], ["cli", "7.2", false],
        ["cli", "7.2.0-beta.1", false], ["cli", "7.2.0-dev.100junk", false], ["cli", "7.2.0-dev.0100", false],
        ["cli", "7.2.0+unverified", false], ["cli", "7.2.0" + " ".repeat(45) + "junk", false],
        ["cli", "", false], ["CLI", "99.0.0", false], ["application", "99.0.0", false],
      ];
      for (const [kind, version, supported] of cases) {
        await schema.query("update devices set last_seen_at = null where id = $1", [fixture.deviceId]);
        const response = await fetch(`${api.baseUrl}/api/device/pulse`, {
          method: "POST",
          headers: { authorization: `Bearer ${fixture.accessToken}`, "content-type": "application/json",
            ...(kind === undefined ? {} : { "x-moat8-client-kind": kind }),
            ...(version === undefined ? {} : { "x-moat8-client-version": version }) },
          body: JSON.stringify({ manifest_version: null }),
        });
        expect(response.status, `${kind} ${version} keeps ordinary Pulse`).toBe(200);
        const device = (await listed(fixture)).devices.find((device) => device.id === fixture.deviceId);
        expect(device?.scope_edit_supported, `${kind} ${version}`).toBe(supported);
      }
      expect((await listed(fixture)).devices.find((device) => device.id === fixture.deviceId)?.client_kind).toBeNull();
    });

    it("leaves old and unknown clients syncing when no product build is verified", async () => {
      const fixture = await enrol();
      const unknown = (await listed(fixture)).devices.find((device) => device.id === fixture.deviceId);
      expect(unknown).toMatchObject({ client_kind: null, scope_edit_supported: false });
      expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
      expect((await fixture.client.get("/api/device/manifest")).status).toBe(200);
      expect((await listed(fixture)).devices.find((device) => device.id === fixture.deviceId)).toMatchObject({ client_kind: null, scope_edit_supported: false });
    });
  });

  // ── Redeeming ──────────────────────────────────────────────────────────────────────────────────

  describe("redeeming a Setup code", () => {
    it("answers {access_token, vault_id} in snake_case — the prototype's one camel leak, corrected", async () => {
      const fixture = await enrol();
      const code = await mintedCode(fixture);

      const response = await redeem(code);
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(200);
      expect(Object.keys(body).sort()).toEqual(["access_token", "vault_id"]);
      expect(body.vault_id).toBe(fixture.scope.vaultId);
      expect(typeof body.access_token).toBe("string");
    });

    it("accepts the code exactly as the dashboard displayed it", async () => {
      const fixture = await enrol();

      // No transformation at all: what `mint` answered is what a person copies, and it redeems.
      expect((await redeem(await mintedCode(fixture))).status).toBe(200);
    });

    it("accepts the code as a person would retype it — case, spacing, and the prefix left off", async () => {
      const fixture = await enrol();

      // Every spelling of one code, each on its own freshly minted one because redeem spends it.
      // The bare canonical form matters as much as the displayed one: a person who has the code
      // from a chat message may well have lost the `M8-` on the way.
      const spellings: readonly ((displayed: string) => string)[] = [
        (displayed) => displayed.toLowerCase(),
        (displayed) => canonicalPart(displayed),
        (displayed) => canonicalPart(displayed).toLowerCase(),
        (displayed) => displayed.replaceAll("-", " "),
        (displayed) => `  ${displayed.replaceAll("-", "")}\n`,
        (displayed) => `m8 ${canonicalPart(displayed).toLowerCase()}`,
      ];

      for (const spell of spellings) {
        const typed = spell(await mintedCode(fixture));
        expect((await redeem(typed)).status, `redeem must accept ${JSON.stringify(typed)}`).toBe(200);
      }
    });

    it("redeems exactly once, and the second attempt cannot tell it apart from a code that never existed", async () => {
      const fixture = await enrol();
      const code = await mintedCode(fixture);

      expect((await redeem(code)).status).toBe(200);

      const second = await redeem(code);
      const neverExisted = await redeem("ZZZZZZZZZZZZ");

      expect(second.status).toBe(401);
      expect(neverExisted.status).toBe(401);
      // Byte for byte identical: an unauthenticated endpoint that distinguished these two would be
      // an oracle for whether a code exists.
      expect(await second.json()).toEqual(await neverExisted.json());
      expect(second.status).toBe(neverExisted.status);

      // And the losing attempt left nothing behind — one code, one Device.
      const { rows } = await schema.query<{ count: string }>("select count(*)::text as count from devices");
      expect(rows[0]?.count).toBe("2"); // the fixture's Device, and this one
    });

    it("refuses an expired code, with the same words", async () => {
      const fixture = await enrol();
      const code = await mintedCode(fixture);
      await schema.query("update setup_codes set expires_at = now() - interval '1 minute' where redeemed_at is null");

      const response = await redeem(code);

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: "unauthorized",
        message: "The setup code could not be redeemed",
      });
    });

    it("gives the Device the Setup code's scope and nothing it asked for", async () => {
      const fixture = await enrol();
      const connectionId = "019fcd00-0000-7000-8000-0000000c0001";
      const code = await mintedCode(fixture, [connectionId]);

      expect((await redeem(code)).status).toBe(200);

      const { rows } = await schema.query<{ sources: unknown; name: string }>(
        "select sources, name from devices order by created_at desc limit 1",
      );
      expect(rows[0]?.sources).toEqual([connectionId]);
      // The name is the code's too — the client's own is only a fallback.
      expect(rows[0]?.name).toBe("Test device");
    });

    it("marks the code spent and records which Device it produced", async () => {
      const fixture = await enrol();
      const code = await mintedCode(fixture);

      expect((await redeem(code)).status).toBe(200);

      // Two codes exist by now — the fixture's own enrollment used one — so this reads the newest.
      const { rows } = await schema.query<{ redeemed_at: Date | null; redeemed_by_device_id: string | null }>(
        "select redeemed_at, redeemed_by_device_id from setup_codes order by created_at desc limit 1",
      );
      expect(rows[0]?.redeemed_at).toBeInstanceOf(Date);
      expect(rows[0]?.redeemed_by_device_id).not.toBe(fixture.deviceId);
      expect(rows[0]?.redeemed_by_device_id).not.toBeNull();
    });
  });

  // ── The bearer guard ───────────────────────────────────────────────────────────────────────────

  describe("the Device guard", () => {
    it("authenticates a Device token and scopes it to the token's Vault", async () => {
      const fixture = await enrol();

      const response = await fixture.client.post("/api/device/revoke");

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ revoked: true });
    });

    it("refuses an unknown token, and a token that is merely well-formed", async () => {
      const fixture = await enrol();

      const unknown = await fetch(`${api.baseUrl}/api/device/revoke`, {
        method: "POST",
        headers: { authorization: `Bearer ${fixture.accessToken}x` },
      });

      expect(unknown.status).toBe(401);
      expect(await unknown.json()).toEqual({ error: "unauthorized", message: "Authentication required" });
    });

    it("takes the Vault from the token and not from a body or a query", async () => {
      const victim = await enrol();
      const attacker = await enrol();

      // Everything a request can say about *whose* Vault this is, said at once — and ignored.
      const response = await attacker.client.request(
        `/api/device/revoke?vault_id=${victim.scope.vaultId}&device_id=${victim.deviceId}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ vault_id: victim.scope.vaultId, device_id: victim.deviceId }),
        },
      );

      expect(response.status).toBe(200);
      const { rows } = await schema.query<{ id: string; revoked_at: Date | null }>(
        "select id, revoked_at from devices",
      );
      const revoked = rows.filter((row) => row.revoked_at !== null).map((row) => row.id);
      expect(revoked).toEqual([attacker.deviceId]);
    });

    it("denies an empty, an unknown and a mixed Source scope — all three", async () => {
      for (const sources of ["[]", '["gmail"]', '["all", "019fcd00-0000-7000-8000-0000000c0001"]']) {
        const fixture = await enrol();
        await schema.query("update devices set sources = $1::jsonb where id = $2", [sources, fixture.deviceId]);

        const response = await fixture.client.post("/api/device/revoke");

        expect(response.status, `sources ${sources} must deny`).toBe(401);
        api.resetRegistrationLimit();
      }
    });
  });

  // ── Revocation ─────────────────────────────────────────────────────────────────────────────────

  describe("revoking a Device", () => {
    it("denies the very next request, with no cache and no grace", async () => {
      const fixture = await enrol();
      expect((await fixture.client.post("/api/device/revoke")).status).toBe(200);

      // The next request. Not "after a TTL" — the row is read on every one of them.
      const next = await fixture.client.post("/api/device/revoke");

      expect(next.status).toBe(401);
    });

    it("is revocable from the dashboard, ungated by step-up even with a stale session", async () => {
      const fixture = await enrol();
      // Two hours old: minting a code would be refused at this point, and revoking must not be.
      await schema.query("update sessions set authenticated_at = now() - interval '2 hours'");

      expect((await mint(fixture)).status).toBe(403);
      const revoked = await postAsBrowser(api, `/api/dashboard/devices/${fixture.deviceId}/revoke`, fixture.browser);

      expect(revoked.status).toBe(200);
      expect(await revoked.json()).toEqual({ revoked: true });
      expect((await fixture.client.post("/api/device/revoke")).status).toBe(401);
    });

    it("leaves the dashboard session alone, and a dashboard logout leaves the Device alone", async () => {
      const fixture = await enrol();

      expect((await fixture.client.post("/api/device/revoke")).status).toBe(200);
      // A Device revoking itself is not a logout.
      const session = await fetch(`${api.baseUrl}/api/auth/session`, {
        headers: { cookie: `session=${fixture.browser.session}` },
      });
      expect(session.status).toBe(200);

      const second = await enrol();
      expect((await postAsBrowser(api, "/api/auth/logout", second.browser)).status).toBe(204);
      // "A dashboard logout that stopped a laptop syncing would be a defect" — its token still works.
      expect((await second.client.post("/api/device/revoke")).status).toBe(200);
    });

    it("refuses another Vault's Device id the way it refuses one that does not exist", async () => {
      const victim = await enrol();
      const attacker = await enrol();

      const crossTenant = await postAsBrowser(api, `/api/dashboard/devices/${victim.deviceId}/revoke`, attacker.browser);
      const missing = await postAsBrowser(
        api,
        "/api/dashboard/devices/019fcd00-0000-7000-8000-00000000dead/revoke",
        attacker.browser,
      );
      const malformed = await postAsBrowser(api, "/api/dashboard/devices/not-a-uuid/revoke", attacker.browser);

      expect(crossTenant.status).toBe(404);
      expect(await crossTenant.json()).toEqual(await missing.json());
      // A malformed id is a 404 rather than the 500 an unchecked uuid cast would produce.
      expect(malformed.status).toBe(404);

      const { rows } = await schema.query<{ revoked_at: Date | null }>("select revoked_at from devices");
      expect(rows.every((row) => row.revoked_at === null)).toBe(true);
    });

    it("lets a Device revoke only itself — the dashboard route refuses a bearer token", async () => {
      const fixture = await enrol();
      const sibling = await redeem(await mintedCode(fixture), "the other laptop");
      expect(sibling.status).toBe(200);
      const { rows } = await schema.query<{ id: string }>(
        "select id from devices order by created_at desc limit 1",
      );
      const siblingId = rows[0]?.id ?? "";

      const attempt = await fixture.client.post(`/api/dashboard/devices/${siblingId}/revoke`);

      expect(attempt.status).toBe(403);
      expect(await attempt.json()).toEqual({ error: "forbidden", message: "A Device may revoke only itself" });
    });
  });

  // ── The show-once property ─────────────────────────────────────────────────────────────────────

  describe("a credential is shown once and never again", () => {
    it("cannot be read back out of any endpoint this server registers", async () => {
      const fixture = await enrol();
      const code = await mintedCode(fixture);
      const redeemed = await redeem(code);
      const { access_token: token } = (await redeemed.json()) as { access_token: string };

      // Every route, twice: once as the browser, once as the Device. Walking the route table rather
      // than naming endpoints is what makes this a property of the surface instead of a spot check —
      // a future route that returned a credential would have to be added here to be missed.
      const routes = registeredRoutes(api.app);
      expect(routes.length).toBeGreaterThan(6);

      for (const route of routes) {
        const path = route.path.replace(":deviceId", fixture.deviceId);
        const responses = [
          await fetch(`${api.baseUrl}${path}`, {
            method: route.method,
            redirect: "manual",
            headers: {
              origin: "https://vault.test",
              cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
              "x-moat8-csrf": fixture.browser.csrf ?? "",
              "x-moat8-vault": fixture.browser.vault!,
              "content-type": "application/json",
            },
            ...(route.method === "GET" ? {} : { body: "{}" }),
          }),
          await fixture.client.request(path, {
            method: route.method,
            headers: { "content-type": "application/json" },
            ...(route.method === "GET" ? {} : { body: "{}" }),
          }),
        ];

        for (const response of responses) {
          const seen = `${JSON.stringify([...response.headers])}\n${await response.text()}`;
          expect(seen, `${routeLabel(route)} must not echo a Device token`).not.toContain(token);
          expect(seen, `${routeLabel(route)} must not echo a Setup code`).not.toContain(code);
        }
      }
    });

    it("is stored as a hash and as nothing else", async () => {
      const fixture = await enrol();
      const code = await mintedCode(fixture);
      const { access_token: token } = (await (await redeem(code)).json()) as { access_token: string };

      // The whole of both tables, as text. If a plaintext credential were in any column — a name, a
      // log field someone added, a jsonb blob — it would be in this string.
      const { rows } = await schema.query<{ dump: string }>(
        "select (select coalesce(json_agg(d)::text, '') from devices d) || " +
          "(select coalesce(json_agg(s)::text, '') from setup_codes s) as dump",
      );
      const dump = rows[0]?.dump ?? "";

      expect(dump).not.toBe("");
      expect(dump).not.toContain(token);
      expect(dump).not.toContain(code);
      expect(dump).toContain(fixture.deviceId);
    });
  });
});
