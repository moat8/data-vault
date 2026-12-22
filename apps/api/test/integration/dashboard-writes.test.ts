import {
  apiErrorCodeSchema,
  cancelSetupCodeResponseSchema,
  dashboardDevicesResponseSchema,
  disconnectResponseSchema,
  mintSetupCodeResponseSchema,
  renameDeviceResponseSchema,
  revokeDeviceResponseSchema,
} from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ManifestFilesRepository } from "../../src/modules/vault/manifest-files.repository.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { anObject } from "../support/enumeration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import {
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  type TestApi,
  bootApi,
  getAsBrowser,
  postAsBrowser,
  putAsBrowser,
} from "../support/sign-in.js";

/**
 * **The Dashboard API's writes, over real HTTP**.
 *
 * Two things are asserted here that nothing else can assert:
 *
 * 1. **Which of them the recent-authentication window gates, and which it deliberately does not.**
 *    `step-up.operations.ts` is the list and `test/step-up-operations.test.ts` reads it; this drives
 *    each route with a *stale* session and watches the guard either refuse or stand aside. A list
 *    that said one thing while the guard did another would pass that test and fail this one.
 * 2. **That disconnecting deletes the files the Source exported**  — not as
 *    a default, but as the definition of the action, which is why the request body is a strict empty
 *    object and why `keep_files` is a parse failure rather than a flag nobody reads.
 */

describeIntegration("the dashboard's writes", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  }, 60_000);

  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  const enrol = (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: nonce, email: `${nonce}@example.com` } });
  };

  /** So every gated route must refuse. */
  const staleSession = (): Promise<unknown> =>
    schema.query("update sessions set authenticated_at = now() - interval '2 hours'");

  const mint = (fixture: TestAccountFixture, sources: unknown = "all"): Promise<Response> =>
    postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources });

  const devicesScreen = async (fixture: TestAccountFixture) =>
    dashboardDevicesResponseSchema.parse(await (await getAsBrowser(api, "/api/dashboard/devices", fixture.browser)).json());

  const redeem = (code: string): Promise<Response> =>
    fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device_name: "a second laptop" }),
    });

  const manifestCount = async (connectionId: string): Promise<number> => {
    const { rows } = await schema.query<{ count: string }>(
      "select count(*)::text as count from manifest_files where connection_id = $1",
      [connectionId],
    );
    return Number(rows[0]?.count ?? "0");
  };

  const manifestVersion = async (vaultId: string): Promise<bigint> => {
    const { rows } = await schema.query<{ manifest_version: string }>(
      "select manifest_version from vaults where id = $1",
      [vaultId],
    );
    return BigInt(rows[0]?.manifest_version ?? "-1");
  };

  // ── Gating, driven rather than read  ───────────────────────────────────

  describe("what the recent-authentication window gates", () => {
    it("refuses minting a Setup code and disconnecting a Connection with a stale session", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope);
      await staleSession();

      const minted = await mint(fixture);
      const disconnected = await postAsBrowser(
        api,
        `/api/dashboard/connections/${connectionId}/disconnect`,
        fixture.browser,
        {},
      );

      for (const response of [minted, disconnected]) {
        expect(response.status).toBe(403);
        // Not `forbidden`: the SPA branches on the code to tell
        // "confirm it is you" from "you may not do this at all".
        expect(await response.json()).toMatchObject({ error: apiErrorCodeSchema.enum.step_up_required });
      }
      // And the gated write did not happen underneath the refusal.
      expect((await schema.query("select 1 from connections where state = 'disconnected'")).rows).toEqual([]);
    });

    it("lets the two defensive writes through a stale session, deliberately and permanently", async () => {
      const fixture = await enrol();
      const minted = mintSetupCodeResponseSchema.parse(await (await mint(fixture)).json());
      const pending = (await devicesScreen(fixture)).setup_codes[0];
      if (!pending) throw new Error("expected one pending setup code");
      await staleSession();

      const cancelled = await postAsBrowser(api, `/api/dashboard/setup-codes/${pending.id}/cancel`, fixture.browser);
      const revoked = await postAsBrowser(api, `/api/dashboard/devices/${fixture.deviceId}/revoke`, fixture.browser);

      // "A defensive action that stops working in the moment it is needed is not a control". Both of these destroy a credential rather than creating one, and both are the
      // thing a person reaches for after something has gone wrong.
      expect(cancelled.status).toBe(200);
      expect(cancelSetupCodeResponseSchema.parse(await cancelled.json())).toEqual({ cancelled: true });
      expect(revoked.status).toBe(200);
      expect(revokeDeviceResponseSchema.parse(await revoked.json())).toEqual({ revoked: true });
      // The code really is dead, not merely hidden.
      expect((await redeem(minted.code)).status).toBe(401);
    });
  });

  // ── Cancelling a Setup code  ──────────────────────────────────────────────────────────

  describe("cancelling a Setup code", () => {
    it("takes it off the screen and out of the world", async () => {
      const fixture = await enrol();
      const minted = mintSetupCodeResponseSchema.parse(await (await mint(fixture)).json());
      const pending = (await devicesScreen(fixture)).setup_codes[0];
      if (!pending) throw new Error("expected one pending setup code");

      expect((await postAsBrowser(api, `/api/dashboard/setup-codes/${pending.id}/cancel`, fixture.browser)).status).toBe(
        200,
      );

      // Off the screen: the pending list excludes cancelled rows.
      expect((await devicesScreen(fixture)).setup_codes).toEqual([]);
      // Out of the world: `redeem` refuses it, with the same words a code that never existed gets,
      // because an unauthenticated endpoint that distinguished them would say whether one exists.
      const refused = await redeem(minted.code);
      const neverExisted = await redeem("ZZZZZZZZZZZZ");
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual(await neverExisted.json());
    });

    it("keeps the row, because it is the record that a credential was minted [spec §9]", async () => {
      const fixture = await enrol();
      await mint(fixture);
      const pending = (await devicesScreen(fixture)).setup_codes[0];
      if (!pending) throw new Error("expected one pending setup code");

      await postAsBrowser(api, `/api/dashboard/setup-codes/${pending.id}/cancel`, fixture.browser);

      const { rows } = await schema.query<{ id: string; cancelled_at: Date | null }>(
        "select id, cancelled_at from setup_codes where id = $1",
        [pending.id],
      );
      // The same reasoning `devices.revoked_at` rests on: a timestamp on a surviving row, not a
      // delete, so the fact that the credential existed survives the fact that it was withdrawn.
      expect(rows[0]?.cancelled_at).toBeInstanceOf(Date);
    });

    it("is idempotent, and the first cancellation time wins", async () => {
      const fixture = await enrol();
      await mint(fixture);
      const pending = (await devicesScreen(fixture)).setup_codes[0];
      if (!pending) throw new Error("expected one pending setup code");

      expect((await postAsBrowser(api, `/api/dashboard/setup-codes/${pending.id}/cancel`, fixture.browser)).status).toBe(
        200,
      );
      const { rows: first } = await schema.query<{ cancelled_at: Date }>(
        "select cancelled_at from setup_codes where id = $1",
        [pending.id],
      );
      expect((await postAsBrowser(api, `/api/dashboard/setup-codes/${pending.id}/cancel`, fixture.browser)).status).toBe(
        200,
      );

      const { rows: second } = await schema.query<{ cancelled_at: Date }>(
        "select cancelled_at from setup_codes where id = $1",
        [pending.id],
      );
      expect(second[0]?.cancelled_at.getTime()).toBe(first[0]?.cancelled_at.getTime());
    });

    it("refuses another Vault's code, an unknown one, a malformed one and a redeemed one alike", async () => {
      const victim = await enrol();
      const attacker = await enrol();
      await mint(victim);
      const theirs = (await devicesScreen(victim)).setup_codes[0];
      if (!theirs) throw new Error("expected one pending setup code");
      // The code the attacker's own enrollment already spent — theirs, and no longer pending.
      const { rows } = await schema.query<{ id: string }>(
        "select id from setup_codes where vault_id = $1 and redeemed_at is not null",
        [attacker.scope.vaultId],
      );
      const spent = rows[0]?.id ?? "";

      const crossTenant = await postAsBrowser(api, `/api/dashboard/setup-codes/${theirs.id}/cancel`, attacker.browser);
      const unknown = await postAsBrowser(api, `/api/dashboard/setup-codes/${newUuidV7()}/cancel`, attacker.browser);
      const malformed = await postAsBrowser(api, "/api/dashboard/setup-codes/not-a-uuid/cancel", attacker.browser);
      const redeemed = await postAsBrowser(api, `/api/dashboard/setup-codes/${spent}/cancel`, attacker.browser);

      for (const response of [crossTenant, unknown, malformed, redeemed]) expect(response.status).toBe(404);
      const expected = await unknown.json();
      expect(await crossTenant.json()).toEqual(expected);
      expect(await malformed.json()).toEqual(expected);
      // A redeemed code is not a pending row on anybody's screen, and there is nothing different for
      // the SPA to do about it — so it gets the same answer rather than a status of its own.
      expect(await redeemed.json()).toEqual(expected);
      // And the victim's code is untouched.
      expect((await devicesScreen(victim)).setup_codes).toHaveLength(1);
    });
  });

  // ── Renaming a Device ──────────────────────────────────────────────────────────────────────────

  describe("renaming a Device", () => {
    const rename = (fixture: TestAccountFixture, deviceId: string, name: unknown): Promise<Response> =>
      putAsBrowser(api, `/api/dashboard/devices/${deviceId}/name`, fixture.browser, { name });

    const credential = async (deviceId: string) =>
      (
        await schema.query<{ token_sha256: string; sources: unknown; revoked_at: Date | null }>(
          "select token_sha256, sources, revoked_at from devices where id = $1",
          [deviceId],
        )
      ).rows[0];

    it("renames it on the Devices screen, normalised by the rule the mint applies", async () => {
      const fixture = await enrol();

      const renamed = await rename(fixture, fixture.deviceId, "  Work   laptop ");

      expect(renamed.status).toBe(200);
      // The answer is the name as stored, so the screen can show exactly what was kept.
      expect(renameDeviceResponseSchema.parse(await renamed.json())).toEqual({ name: "Work laptop" });
      const row = (await devicesScreen(fixture)).devices.find((device) => device.id === fixture.deviceId);
      expect(row?.name).toBe("Work laptop");
    });

    it("changes nothing the Device can read — the scope and the token are untouched", async () => {
      const fixture = await enrol();
      const before = await credential(fixture.deviceId);

      expect((await rename(fixture, fixture.deviceId, "Renamed")).status).toBe(200);

      expect(await credential(fixture.deviceId)).toEqual(before);
    });

    it("goes through a stale session, because a name grants nothing", async () => {
      const fixture = await enrol();
      await staleSession();

      expect((await rename(fixture, fixture.deviceId, "Still mine")).status).toBe(200);
    });

    it("renames a turned-off Device too, and leaves it turned off", async () => {
      const fixture = await enrol();
      await postAsBrowser(api, `/api/dashboard/devices/${fixture.deviceId}/revoke`, fixture.browser);

      expect((await rename(fixture, fixture.deviceId, "Old laptop")).status).toBe(200);

      const row = (await devicesScreen(fixture)).devices.find((device) => device.id === fixture.deviceId);
      expect(row?.name).toBe("Old laptop");
      expect(row?.revoked_at).not.toBeNull();
    });

    it("refuses a blank name and one past the limit, and keeps the old one", async () => {
      const fixture = await enrol();
      const before = (await devicesScreen(fixture)).devices.find((device) => device.id === fixture.deviceId)?.name;

      for (const name of ["   ", "x".repeat(81), 42]) {
        expect((await rename(fixture, fixture.deviceId, name)).status).toBe(400);
      }

      const after = (await devicesScreen(fixture)).devices.find((device) => device.id === fixture.deviceId)?.name;
      expect(after).toBe(before);
    });

    it("refuses another Vault's Device, an unknown one and a malformed one alike", async () => {
      const victim = await enrol();
      const attacker = await enrol();
      const before = (await devicesScreen(victim)).devices.find((device) => device.id === victim.deviceId)?.name;

      const crossTenant = await rename(attacker, victim.deviceId, "Mine now");
      const unknown = await rename(attacker, newUuidV7(), "Mine now");
      const malformed = await rename(attacker, "not-a-uuid", "Mine now");

      for (const response of [crossTenant, unknown, malformed]) expect(response.status).toBe(404);
      const expected = await unknown.json();
      expect(await crossTenant.json()).toEqual(expected);
      expect(await malformed.json()).toEqual(expected);
      // And the victim's Device keeps its name.
      const after = (await devicesScreen(victim)).devices.find((device) => device.id === victim.deviceId)?.name;
      expect(after).toBe(before);
    });
  });

  // ── Disconnecting  ─────────────────────────────────────────────────────

  describe("disconnecting a Connection", () => {
    const disconnect = (fixture: TestAccountFixture, connectionId: string, body?: unknown): Promise<Response> =>
      postAsBrowser(api, `/api/dashboard/connections/${connectionId}/disconnect`, fixture.browser, body);

    const withFiles = async (fixture: TestAccountFixture): Promise<string> => {
      const connectionId = await aConnection(schema, fixture.scope, { accountLabel: "local samples" });
      const files = new ManifestFilesRepository(schema.db);
      for (const name of ["one", "two", "three"]) {
        await files.upsertByIdentity(fixture.scope, connectionId, anObject({ sourceObjectId: name, path: `n/${name}.md` }));
      }
      return connectionId;
    };

    it("deletes the files the Source exported, and bumps the version that makes it stick", async () => {
      const fixture = await enrol();
      const connectionId = await withFiles(fixture);
      expect(await manifestCount(connectionId)).toBe(3);
      const versionBefore = await manifestVersion(fixture.scope.vaultId);

      const response = await disconnect(fixture, connectionId, {});

      expect(response.status).toBe(200);
      // The body is the connect path's, which survived the collapse of the two disconnects: it also
      // says what became of the grant at the provider. `provider_grant_remains` is `true` because
      // this build calls no revocation endpoint and says so rather than implying otherwise.
      const body = disconnectResponseSchema.parse(await response.json());
      expect(body.connection.state).toBe("disconnected");
      expect(body.provider_grant_remains).toBe(true);
      expect(await manifestCount(connectionId)).toBe(0);
      // The bump is what makes the smaller Manifest *legitimately* smaller rather than
      // indistinguishable from a truncated one.
      expect(await manifestVersion(fixture.scope.vaultId)).toBeGreaterThan(versionBefore);
    });

    it("takes the card off the Sources screen and detaches the credential", async () => {
      const fixture = await enrol();
      const connectionId = await withFiles(fixture);

      expect((await disconnect(fixture, connectionId, {})).status).toBe(200);

      const { rows } = await schema.query<{ state: string; connected_at: Date | null }>(
        "select state, connected_at from connections where id = $1",
        [connectionId],
      );
      // The row survives — a hard delete would take `manifest_files.connection_id`'s foreign key
      // with it — but it is `disconnected`, which has no card.
      expect(rows[0]?.state).toBe("disconnected");
      expect(rows[0]?.connected_at).toBeNull();
      expect((await getAsBrowser(api, `/api/dashboard/connections/${connectionId}`, fixture.browser)).status).toBe(404);
    });

    it("takes no body, strictly — `keep_files` is a parse failure and not a preference", async () => {
      const fixture = await enrol();
      const connectionId = await withFiles(fixture);

      const withFlag = await disconnect(fixture, connectionId, { keep_files: true });

      expect(withFlag.status).toBe(400);
      expect((await withFlag.json()) as { error: string }).toMatchObject({ error: "validation_failed" });
      // The files are still there: the refusal happened at the door.
      expect(await manifestCount(connectionId)).toBe(3);
      // And with no body at all it goes through, which is what the SPA sends — the dialog is a
      // confirmation, not a form.
      expect((await disconnect(fixture, connectionId)).status).toBe(200);
      expect(await manifestCount(connectionId)).toBe(0);
    });

    it("refuses another Vault's Connection, an unknown one and an already disconnected one alike", async () => {
      const victim = await enrol();
      const attacker = await enrol();
      const theirs = await withFiles(victim);
      const mineButGone = await aConnection(schema, attacker.scope, { state: "disconnected" });

      const crossTenant = await disconnect(attacker, theirs, {});
      const unknown = await disconnect(attacker, newUuidV7(), {});
      const malformed = await disconnect(attacker, "not-a-uuid", {});
      const alreadyGone = await disconnect(attacker, mineButGone, {});

      for (const response of [crossTenant, unknown, malformed, alreadyGone]) expect(response.status).toBe(404);
      const expected = await unknown.json();
      expect(await crossTenant.json()).toEqual(expected);
      expect(await malformed.json()).toEqual(expected);
      expect(await alreadyGone.json()).toEqual(expected);
      // Nothing of the victim's was touched — the scope is in the `where`, so the refusal is not a
      // check somebody remembered to write.
      expect(await manifestCount(theirs)).toBe(3);
    });

    it("leaves the other Connections' files exactly where they were", async () => {
      const fixture = await enrol();
      const going = await withFiles(fixture);
      const staying = await aConnection(schema, fixture.scope, { accountLabel: "still here" });
      await new ManifestFilesRepository(schema.db).upsertByIdentity(
        fixture.scope,
        staying,
        anObject({ sourceObjectId: "kept", path: "n/kept.md" }),
      );

      expect((await disconnect(fixture, going, {})).status).toBe(200);

      expect(await manifestCount(going)).toBe(0);
      // The purge is scoped to one Connection's slice and to nothing wider.
      expect(await manifestCount(staying)).toBe(1);
    });
  });
});
