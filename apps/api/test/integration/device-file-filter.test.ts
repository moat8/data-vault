import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import type { EnumeratedObject } from "../../src/modules/vault/enumeration.js";
import { CLIENT_VERSION_HEADER } from "../../src/platform/http/client-version.guard.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { FIXTURE_CLIENT_VERSION, type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { ensureConnection, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { aCompletedFullEnumeration, anObject } from "../support/enumeration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, getAsBrowser, postAsBrowser } from "../support/sign-in.js";

/**
 * **Per-Connection file filters, end to end**:
 * minted from a real session, redeemed by a real Device, and enforced on every Device read — a
 * filtered-out file does not exist for that Device.
 */

interface FilteredDevice {
  readonly get: (path: string) => Promise<Response>;
  readonly post: (path: string, body: unknown) => Promise<Response>;
}

describeIntegration("per-Connection file filters", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let reconciliation: ReconciliationService;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    reconciliation = api.app.get(ReconciliationService);
  });

  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  let seq = 0;
  const enrol = async (sources: "all" | string[]): Promise<TestAccountFixture> => {
    seq += 1;
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `file-filter-${seq}-${newUuidV7()}`, email: `filter-${seq}@example.com` },
      sources,
    });
  };

  const reconcile = async (scope: VaultScope, connectionId: string, objects: readonly EnumeratedObject[]) => {
    await ensureConnection(schema, scope, connectionId);
    const outcome = await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(connectionId, objects));
    if (!outcome.reconciled) throw new Error(`the fixture's enumeration was refused: ${outcome.refusal}`);
  };

  const mint = (fixture: TestAccountFixture, body: unknown): Promise<Response> =>
    postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, {
      device_name: "filtered device",
      ...(body as object),
    });

  /** Mints a code with this body from the fixture's session and redeems it as a second Device. */
  const enrolFiltered = async (fixture: TestAccountFixture, body: unknown): Promise<FilteredDevice> => {
    const minted = await mint(fixture, body);
    expect(minted.status).toBe(201);
    const { code } = (await minted.json()) as { code: string };
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device_name: "filtered device" }),
    });
    expect(redeemed.status).toBe(200);
    const { access_token: token } = (await redeemed.json()) as { access_token: string };
    const headers = { authorization: `Bearer ${token}`, [CLIENT_VERSION_HEADER]: FIXTURE_CLIENT_VERSION };
    return {
      get: (path) => fetch(`${api.baseUrl}${path}`, { headers }),
      post: (path, payload) =>
        fetch(`${api.baseUrl}${path}`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
    };
  };

  const manifestPaths = async (device: FilteredDevice): Promise<string[]> => {
    const response = await device.get("/api/device/manifest");
    expect(response.status).toBe(200);
    const page = (await response.json()) as { items: { path: string }[] };
    return page.items.map((item) => item.path);
  };

  const download = (device: FilteredDevice, path: string): Promise<Response> =>
    device.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);

  /** Two Connections: `mail` gets a filter, `notes` gets none. */
  const setUp = async () => {
    const mail = newUuidV7();
    const notes = newUuidV7();
    const fixture = await enrol([mail, notes]);
    await reconcile(fixture.scope, mail, [
      anObject({ sourceObjectId: "m1", path: "mail/Invoice-March__t1.md" }),
      anObject({ sourceObjectId: "m2", path: "mail/invoice newsletter__t2.md" }),
      anObject({ sourceObjectId: "m3", path: "mail/Lunch plans__t3.md" }),
      anObject({ sourceObjectId: "m4", path: "mail/invoice/receipt__t4.md" }),
      anObject({ sourceObjectId: "m5", path: "mail/100% discount__t5.md" }),
      anObject({ sourceObjectId: "m6", path: "mail/100x discount__t6.md" }),
    ]);
    await reconcile(fixture.scope, notes, [anObject({ sourceObjectId: "n1", path: "notes/anything.md" })]);
    return { fixture, mail, notes };
  };

  it("serves only the files that pass — include, exclude wins, no case, literal %, and never a folder", async () => {
    const { fixture, mail, notes } = await setUp();
    const device = await enrolFiltered(fixture, {
      sources: [mail, notes],
      file_filters: { [mail]: { include: ["INVOICE", "100%"], exclude: ["Newsletter"] } },
    });

    expect(await manifestPaths(device)).toEqual([
      "mail/100% discount__t5.md",
      "mail/Invoice-March__t1.md",
      "notes/anything.md",
    ]);
  });

  it("answers a filtered-out path the way it answers one that never existed", async () => {
    const { fixture, mail, notes } = await setUp();
    const device = await enrolFiltered(fixture, {
      sources: [mail, notes],
      file_filters: { [mail]: { include: ["invoice"], exclude: ["newsletter"] } },
    });

    const filtered = await download(device, "mail/Lunch plans__t3.md");
    const neverExisted = await download(device, "mail/no-such-file.md");
    expect(filtered.status).toBe(404);
    expect(await filtered.json()).toEqual(await neverExisted.json());
    // A file that passes is found — no bytes are buffered, so it is "come back later", not 404.
    expect((await download(device, "mail/Invoice-March__t1.md")).status).toBe(503);

    const prepared = await device.post("/api/device/prepare", {
      paths: ["mail/Lunch plans__t3.md", "mail/invoice newsletter__t2.md"],
    });
    expect(prepared.status).toBe(200);
    const report = (await prepared.json()) as { results: { path: string; outcome: string }[] };
    expect(report.results.map((result) => result.outcome)).toEqual(["gone", "gone"]);
  });

  it("counts only what the Device can see in the pulse's delivery denominators", async () => {
    const { fixture, mail, notes } = await setUp();
    const device = await enrolFiltered(fixture, {
      sources: [mail, notes],
      file_filters: { [mail]: { include: ["invoice"] } },
    });

    const pulse = await device.post("/api/device/pulse", {
      manifest_version: null,
      last_sync: {
        manifest_version: "1",
        listed: 4,
        written: 4,
        present: 0,
        missing: 0,
        failed: 0,
        too_large: 0,
        finished_at: new Date().toISOString(),
      },
    });
    expect(pulse.status).toBe(200);
    const { rows } = await schema.query<{ server_listed: number; server_total: number }>(
      "select d.server_listed, d.server_total from deliveries d join devices v on v.id = d.device_id where v.name = 'filtered device' and v.vault_id = $1",
      [fixture.scope.vaultId],
    );
    // Invoice-March and invoice newsletter pass; invoice/receipt does not (folder); plus notes' one file.
    expect(rows).toEqual([{ server_listed: 3, server_total: 3 }]);
  });

  it("gives a Device without a filter everything its Sources hold", async () => {
    const { fixture, mail, notes } = await setUp();
    expect(await manifestPaths(await enrolFiltered(fixture, { sources: [mail, notes] }))).toHaveLength(7);
  });

  it("stores the normalised filter and shows it on the Devices screen, null where there is none", async () => {
    const { fixture, mail, notes } = await setUp();
    await enrolFiltered(fixture, {
      sources: [mail, notes],
      file_filters: { [mail]: { include: [" Invoice ", "invoice", ""] }, [notes]: { exclude: [" "] } },
    });
    const pending = await mint(fixture, { sources: [mail], file_filters: { [mail]: { exclude: ["spam"] } } });
    expect(pending.status).toBe(201);

    const screen = (await (await getAsBrowser(api, "/api/dashboard/devices", fixture.browser)).json()) as {
      devices: { name: string; file_filters: unknown }[];
      setup_codes: { file_filters: unknown }[];
    };
    // By name, not by the screen's order: that is `created_at`, which this test is not about.
    expect(screen.devices.map((device) => [device.name, device.file_filters]).sort()).toEqual([
      ["filtered device", { [mail]: { include: ["Invoice"] } }],
      ["fixture device", null],
    ]);
    expect(screen.setup_codes.map((code) => code.file_filters)).toEqual([{ [mail]: { exclude: ["spam"] } }]);
  });

  it("refuses a filter beside \"all\", and one keyed by a Connection the code does not name", async () => {
    const { fixture, mail, notes } = await setUp();

    const withAll = await mint(fixture, { sources: "all", file_filters: { [mail]: { include: ["x"] } } });
    const foreignKey = await mint(fixture, { sources: [mail], file_filters: { [notes]: { include: ["x"] } } });

    for (const response of [withAll, foreignKey]) {
      expect(response.status).toBe(400);
      expect((await response.json()) as { error: string }).toMatchObject({ error: "validation_failed" });
    }
  });

  it("refuses two filter keys that are one Connection id in different case, rather than merging them", async () => {
    const { fixture, mail } = await setUp();

    const response = await mint(fixture, {
      sources: [mail, mail.toUpperCase()],
      file_filters: { [mail]: { exclude: ["secret"] }, [mail.toUpperCase()]: { include: [".md"] } },
    });

    expect(response.status).toBe(400);
    expect((await response.json()) as { error: string }).toMatchObject({ error: "validation_failed" });
  });

  it("refuses a needle jsonb cannot store — NUL, a lone surrogate — with a 400, never a 500", async () => {
    const { fixture, mail } = await setUp();

    const nul = await mint(fixture, { sources: [mail], file_filters: { [mail]: { include: ["a b"] } } });
    const surrogate = await mint(fixture, { sources: [mail], file_filters: { [mail]: { exclude: ["\uD800"] } } });

    for (const response of [nul, surrogate]) {
      expect(response.status).toBe(400);
      expect((await response.json()) as { error: string }).toMatchObject({ error: "validation_failed" });
    }
  });

  it("stores an upper-case Source and filter key lower-case, and still filters by it", async () => {
    const { fixture, mail } = await setUp();
    const device = await enrolFiltered(fixture, {
      sources: [mail.toUpperCase()],
      file_filters: { [mail.toUpperCase()]: { include: ["invoice"] } },
    });

    const { rows } = await schema.query<{ sources: unknown; file_filters: unknown }>(
      "select sources, file_filters from devices where name = 'filtered device' and vault_id = $1",
      [fixture.scope.vaultId],
    );
    expect(rows).toEqual([{ sources: [mail], file_filters: { [mail]: { include: ["invoice"] } } }]);
    expect(await manifestPaths(device)).toEqual(["mail/Invoice-March__t1.md", "mail/invoice newsletter__t2.md"]);

    const screen = (await (await getAsBrowser(api, "/api/dashboard/devices", fixture.browser)).json()) as {
      devices: { name: string; file_filters: unknown }[];
    };
    expect(screen.devices.find((row) => row.name === "filtered device")?.file_filters).toEqual({
      [mail]: { include: ["invoice"] },
    });
  });

  it("denies a Device whose stored file_filters does not parse — fail closed, 401", async () => {
    const { fixture, mail, notes } = await setUp();
    const device = await enrolFiltered(fixture, { sources: [mail, notes] });
    await schema.query(
      "update devices set file_filters = $1::jsonb where name = 'filtered device' and vault_id = $2",
      [JSON.stringify({ [mail]: { include: "invoice" } }), fixture.scope.vaultId],
    );

    expect((await device.get("/api/device/manifest")).status).toBe(401);
  });
});
