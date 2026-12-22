import {replaceDeviceScopeResponseSchema} from "@moat8/contract";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {MIGRATIONS_FOLDER} from "../../src/platform/db/migrate.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { ensureConnection, reconcileLive } from "../support/connection-fixture.js";
import { aCompletedFullEnumeration, anObject } from "../support/enumeration.js";
import { DeviceTokenAuthenticator } from "../../src/modules/identity/device-token.authenticator.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, getAsBrowser, putAsBrowser, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

// Controlled build evidence; published support stays closed.
vi.mock("../../src/modules/identity/scope-edit-builds.js", () => ({ VERIFIED_SCOPE_EDIT_BUILDS: {
  cli: { production: "9.9.9", dev: null }, desktop: { production: null, dev: null },
} }));

describeIntegration("editing an existing Device scope", () => {
  const schema = useIntegrationSchema();
  let api: TestApi;
  let google: FakeGoogle;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  });
  afterAll(async () => { await api.close(); await google.close(); });
  async function fixture() {
    api.resetRegistrationLimit();
    const f = await createTestAccount({ api, google, schema, identity: { sub: newUuidV7(), email: `${newUuidV7()}@example.com` } });
    await f.client.get("/api/device/manifest", { headers: { "x-moat8-client-kind": "cli" } });
    return f;
  }
  const edit = (f: TestAccountFixture, body: unknown, id = f.deviceId) =>
    putAsBrowser(api, `/api/dashboard/devices/${id}/scope`, f.browser, body);
  const page = async (f: TestAccountFixture, query = "") => (await (await f.client.get(`/api/device/manifest${query}`)).json()) as { items: {path: string}[]; manifest_version: string; next_cursor: string | null };
  const pulse = async (f: TestAccountFixture, version: string) => (await (await f.client.post("/api/device/pulse", { manifest_version: version })).json()) as {status: string; manifest_version: string};
  async function content(f: TestAccountFixture, id: string) {
    await ensureConnection(schema, f.scope, id);
    await reconcileLive(api.app.get(ReconciliationService), schema, f.scope, aCompletedFullEnumeration(id, [
      anObject({sourceObjectId: "keep", path: "mail/keep.md"}), anObject({sourceObjectId: "drop", path: "mail/drop.md"}),
    ]));
  }

  it("replaces scope and filters, wakes only this Device, and keeps canonical no-op idle", async () => {
    const f = await fixture();
    const mail = newUuidV7();
    await content(f, mail);
    const before = await page(f);
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", f.browser, {sources: "all"});
    const {code} = await minted.json() as {code: string};
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({code, device_name: "sibling"})});
    const {access_token} = await redeemed.json() as {access_token: string};
    const sibling = () => fetch(`${api.baseUrl}/api/device/pulse`, {method: "POST", headers: {authorization: `Bearer ${access_token}`, "x-moat8-client-version": "9.9.9", "content-type": "application/json"}, body: JSON.stringify({manifest_version: before.manifest_version})});
    const saved = await edit(f, {sources: [mail.toUpperCase(), mail], file_filters: {[mail.toUpperCase()]: {include: [" keep ", "KEEP", ""]}}});
    expect(saved.status).toBe(200);
    expect(replaceDeviceScopeResponseSchema.parse(await saved.json())).toEqual({sources: [mail], file_filters: {[mail]: {include: ["keep"]}}});
    expect(await page(f)).toMatchObject({items: [{path: "mail/keep.md"}], manifest_version: "2"});
    expect(await pulse(f, before.manifest_version)).toMatchObject({status: "behind", manifest_version: "2"});
    expect(await (await sibling()).json()).toMatchObject({status: "up_to_date", manifest_version: before.manifest_version});
    expect((await edit(f, {sources: [mail], file_filters: {[mail]: {include: ["KEEP"]}}})).status).toBe(200);
    expect(await pulse(f, "2")).toMatchObject({status: "up_to_date", manifest_version: "2"});
    expect((await edit(f, {sources: [mail]})).status).toBe(200);
    expect(await page(f)).toMatchObject({manifest_version: "3"});
    expect((await page(f)).items).toHaveLength(2);
    expect((await edit(f, {sources: "all", file_filters: {}})).status).toBe(200);
    expect(await page(f)).toMatchObject({manifest_version: "4"});
  });
  it("retains saved missing ids/filters but refuses foreign additions and invalid replacements atomically", async () => {
    const missing = newUuidV7();
    const f = await fixture();
    const mail = newUuidV7();
    await content(f, mail);
    // An existing saved unavailable Connection (including historic UUID casing).
    await schema.query("update devices set sources = $1::jsonb, file_filters = $2::jsonb where id = $3", [JSON.stringify([missing.toUpperCase(), mail]), JSON.stringify({[missing.toUpperCase()]: {exclude: ["secret"]}}), f.deviceId]);
    const noOp = await edit(f, {sources: [mail, missing], file_filters: {[missing]: {exclude: ["secret"]}}});
    expect(noOp.status).toBe(200);
    expect(await noOp.json()).toEqual({sources: [mail, missing], file_filters: {[missing]: {exclude: ["secret"]}}});
    expect(await page(f)).toMatchObject({manifest_version: "1"});
    const saved = {sources: [mail, missing], file_filters: {[missing]: {exclude: ["secret"]}, [mail]: {include: ["keep", "not-matching"]}}};
    expect((await edit(f, saved)).status).toBe(200);
    const before = await page(f);
    expect((await edit(f, {sources: [missing.toUpperCase(), mail], file_filters: {[mail]: {include: ["NOT-MATCHING", "keep", "KEEP"]}, [missing]: {exclude: ["SECRET"]}}})).status).toBe(200);
    expect(await page(f)).toEqual(before);
    for (const invalid of [
      {}, {sources: []}, {sources: [newUuidV7()]}, {sources: [missing, newUuidV7()]},
      {sources: "all", file_filters: {[mail]: {include: ["x"]}}},
      {sources: [mail], file_filters: {[missing]: {include: ["x"]}}},
      {sources: [mail], file_filters: {[mail]: {include: ["x".repeat(65)]}}},
      {sources: [mail], file_filters: {[mail]: {exclude: ["\u0000"]}}},
      {sources: [mail], file_filters: {[mail]: {include: Array.from({length: 21}, (_, i) => String(i))}}},
      {sources: [mail], file_filters: {[mail]: {include: ["x"]}, [mail.toUpperCase()]: {include: ["y"]}}},
    ]) expect((await edit(f, invalid)).status).toBe(400);
    const foreign = await fixture();
    const foreignConnection = newUuidV7();
    await content(foreign, foreignConnection);
    expect((await edit(f, {sources: [missing, foreignConnection]})).status).toBe(400);
    expect(await page(f)).toEqual(before);
    const screen = await (await getAsBrowser(api, "/api/dashboard/devices", f.browser)).json() as {devices: {id: string; sources: unknown; file_filters: unknown}[]};
    expect(screen.devices.find(d => d.id === f.deviceId)).toMatchObject(saved);
    expect((await edit(f, {sources: [mail], file_filters: {}})).status).toBe(200);
    expect((await page(f)).items).toHaveLength(2);
  });

  it("requires owner Session, CSRF and central recent-auth, and does not disclose ineligible targets", async () => {
    const f = await fixture();
    const foreign = await fixture();
    const route = `/api/dashboard/devices/${f.deviceId}/scope`;
    expect((await putAsBrowser(api, route, {}, {sources: "all"})).status).toBe(401);
    expect((await putAsBrowser(api, route, {session: f.browser.session, vault: f.browser.vault}, {sources: "all"})).status).toBe(403);
    expect((await f.client.request(route, {method: "PUT", headers: {"content-type": "application/json"}, body: JSON.stringify({sources: "all"})})).status).toBe(401);
    for (const target of [foreign.deviceId, newUuidV7(), "bad-id"]) {
      const denied = await edit(f, {sources: "all"}, target);
      expect(denied.status).toBe(404);
      expect(await denied.json()).toMatchObject({error: "not_found", message: "No such device"});
    }
    await schema.query("update devices set last_seen_at = now() - interval '2 minutes' where id = $1", [f.deviceId]);
    expect((await f.client.get("/api/device/manifest", {headers: {"x-moat8-client-kind": "unknown"}})).status).toBe(200);
    expect((await edit(f, {sources: "all"})).status).toBe(409);
    await schema.query("update sessions set authenticated_at = now() - interval '2 hours' where account_id = $1", [f.accountId]);
    const stale = await edit(f, {sources: "all"});
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({error: "step_up_required"});
    await postAsBrowser(api, `/api/dashboard/devices/${foreign.deviceId}/revoke`, foreign.browser);
    expect((await edit(foreign, {sources: "all"})).status).toBe(404);
  });

  it("keeps zero non-authoritative and uses the exact bigint sum for both Manifest and Pulse", async () => {
    const f = await fixture();
    const mail = newUuidV7();
    await ensureConnection(schema, f.scope, mail);
    expect((await edit(f, {sources: [mail]})).status).toBe(200);
    expect(await page(f)).toMatchObject({manifest_version: "0"});
    expect(await pulse(f, "0")).toMatchObject({status: "up_to_date", manifest_version: "0"});
    await schema.query("update vaults set manifest_version = 9007199254740993 where id = $1", [f.scope.vaultId]);
    await schema.query("update devices set scope_revision = 9007199254740995 where id = $1", [f.deviceId]);
    expect(await page(f)).toMatchObject({manifest_version: "18014398509481988"});
    expect(await pulse(f, "18014398509481988")).toMatchObject({status: "up_to_date", manifest_version: "18014398509481988"});
    expect((await edit(f, {sources: "all"})).status).toBe(200);
    expect(await page(f)).toMatchObject({manifest_version: "18014398509481989"});
    await schema.query("update vaults set manifest_version = manifest_version + 1 where id = $1", [f.scope.vaultId]);
    expect(await pulse(f, "18014398509481989")).toMatchObject({status: "behind", manifest_version: "18014398509481990"});
  });

  it("labels an admitted old-rights response with its old version and discovers changes during pagination", async () => {
    const f = await fixture();
    const mail = newUuidV7();
    await content(f, mail);
    let release!: () => void;
    let resolved!: () => void;
    const admitted = new Promise<void>(r => {resolved = r;});
    const gate = new Promise<void>(r => {release = r;});
    const original = DeviceTokenAuthenticator.prototype.authenticate;
    const spy = vi.spyOn(DeviceTokenAuthenticator.prototype, "authenticate").mockImplementationOnce(async function (this: DeviceTokenAuthenticator, ...args) {
      const principal = await original.apply(this, args);
      resolved();
      await gate;
      return principal;
    });
    const oldRead = page(f, "?limit=1");
    try {
      await admitted;
      expect((await edit(f, {sources: [mail], file_filters: {[mail]: {include: ["keep"]}}})).status).toBe(200);
    } finally { release(); spy.mockRestore(); }
    const first = await oldRead;
    expect(first).toMatchObject({manifest_version: "1", items: [{path: "mail/drop.md"}]});
    expect(first.next_cursor).toBeTruthy();
    expect(await page(f, `?cursor=${first.next_cursor}`)).toMatchObject({manifest_version: "2", items: [{path: "mail/keep.md"}]});
    expect(await pulse(f, first.manifest_version)).toMatchObject({status: "behind", manifest_version: "2"});
    expect((await f.client.get("/api/device/files/download?path=mail%2Fdrop.md")).status).toBe(404);
    expect(await (await f.client.post("/api/device/prepare", {paths: ["mail/drop.md"]})).json()).toMatchObject({results: [{path: "mail/drop.md", outcome: "gone"}]});
    expect((await f.client.get("/api/device/instructions")).status).toBe(200);
  });

  it("serializes simultaneous replacements and a queued Save cannot revive a revoked Device", async () => {
    const f = await fixture();
    const mail = newUuidV7();
    await content(f, mail);
    const writes = await Promise.all([edit(f, {sources: [mail], file_filters: {[mail]: {include: ["keep"]}}}), edit(f, {sources: [mail], file_filters: {[mail]: {include: ["drop"]}}})]);
    expect(writes.map(r => r.status)).toEqual([200, 200]);
    expect(await page(f)).toMatchObject({manifest_version: "3"});
    const lock = await schema.pool.connect();
    try {
      await lock.query("begin");
      await lock.query("update devices set revoked_at = now() where id = $1", [f.deviceId]);
      const saving = edit(f, {sources: "all"});
      await lock.query("commit");
      expect((await saving).status).toBe(404);
      expect((await f.client.get("/api/device/manifest")).status).toBe(401);
    } finally { await lock.query("rollback"); lock.release(); }
  });

  it("updates instruction membership and version through the same saved Source/filter boundary", async () => {
    const f = await fixture();
    const mail = newUuidV7();
    await ensureConnection(schema, f.scope, mail, "gmail");
    await reconcileLive(api.app.get(ReconciliationService), schema, f.scope, aCompletedFullEnumeration(mail, [
      anObject({sourceType: "gmail", kind: "email_thread", sourceObjectId: "thread", path: "gmail/one@example.com/2026/11/keep__thread.md"}),
    ]));
    const before = await (await f.client.get("/api/device/instructions")).json() as {version: string; files: {path: string; content: string}[]};
    expect(before.files.map(file => file.path)).toContain("gmail/AGENTS.md");
    expect((await edit(f, {sources: [mail], file_filters: {[mail]: {include: ["does-not-match"]}}})).status).toBe(200);
    const after = await (await f.client.get("/api/device/instructions")).json() as {version: string; files: {path: string; content: string}[]};
    expect(after.version).not.toBe(before.version);
    expect(after.files.map(file => file.path)).toEqual(["AGENTS.md", "CLAUDE.md"]);
    expect(JSON.stringify(after)).not.toContain("one%40example.com");
  });

  it("adds the zero revision to existing live and revoked rows without changing their rights or credentials", async () => {
    const f = await fixture();
    const revoked = await fixture();
    const mail = newUuidV7();
    await content(f, mail);
    expect((await edit(f, {sources: [mail], file_filters: {[mail]: {include: ["keep"]}}})).status).toBe(200);
    await postAsBrowser(api, `/api/dashboard/devices/${revoked.deviceId}/revoke`, revoked.browser);
    const before = (await schema.query("select to_jsonb(d) - 'scope_revision' as device from devices d order by id")).rows;
    await schema.query("alter table devices drop constraint devices_scope_revision_nonnegative, drop column scope_revision");
    const migration = await schema.pool.connect();
    try {
      await migration.query("begin");
      await migration.query(readFileSync(join(MIGRATIONS_FOLDER, "0064_device_scope_revision.sql"), "utf8"));
      await migration.query("commit");
    } finally {await migration.query("rollback"); migration.release();}
    expect((await schema.query("select to_jsonb(d) - 'scope_revision' as device from devices d order by id")).rows).toEqual(before);
    expect((await schema.query("select distinct scope_revision::text as revision from devices")).rows).toEqual([{revision: "0"}]);
    expect(await page(f)).toMatchObject({manifest_version: "1", items: [{path: "mail/keep.md"}]});
    expect((await revoked.client.get("/api/device/manifest")).status).toBe(401);
  });

  it("rolls back the whole replacement rather than wrapping an exhausted bigint revision", async () => {
    const f = await fixture();
    const mail = newUuidV7();
    await content(f, mail);
    await schema.query("update devices set scope_revision = 9223372036854775807 where id = $1", [f.deviceId]);
    const before = await page(f);
    expect(before.manifest_version).toBe("9223372036854775808");
    expect((await edit(f, {sources: [mail], file_filters: {[mail]: {include: ["keep"]}}})).status).toBe(500);
    expect(await page(f)).toEqual(before);
    const dashboard = await (await getAsBrowser(api, "/api/dashboard/devices", f.browser)).json() as {devices: {id: string; sources: unknown; file_filters: unknown}[]};
    expect(dashboard.devices.find(d => d.id === f.deviceId)).toMatchObject({sources: "all", file_filters: null});
  });

});
