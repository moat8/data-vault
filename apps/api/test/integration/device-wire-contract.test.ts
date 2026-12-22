import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  errorEnvelopeSchema,
  manifestPageSchema,
  prepareRequestSchema,
  prepareResponseSchema,
  pulseRequestSchema,
  pulseResponseSchema,
  redeemRequestSchema,
  redeemResponseSchema,
  revokeSelfResponseSchema,
} from "@moat8/contract";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import type { EnumeratedObject } from "../../src/modules/vault/enumeration.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { ensureConnection, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { aCompletedFullEnumeration, anObject, anUnretrievableObject, contentHashOf } from "../support/enumeration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, postAsBrowser } from "../support/sign-in.js";

/**
 * **`packages/contract`'s Device half, parsed against the bytes this server actually sends**.
 *
 * This is the only form the proof can take. `apps/api` cannot import these schemas: its DTOs are
 * camelCase and the wire's `snake_case` is produced by a global interceptor *after* a handler has
 * returned, so a shared import would compare two things neither of which is the wire. What crosses
 * the wire is a response body, and this file parses one from **each of the six Device routes**
 *  with the schema a shipped client will use.
 *
 * Strictness is what makes it a test rather than a formality. `manifestPageSchema` refuses an
 * unknown `refresh.state`, a `nextCursor`, an absent `manifest_version`; so a server that drifts
 * fails here instead of shipping a client that quietly mis-reads it.
 */

describeIntegration("the Device wire, parsed by the contract", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let reconciliation: ReconciliationService;
  let buffer: DeliveryBufferService;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    reconciliation = api.app.get(ReconciliationService);
    buffer = api.app.get(DeliveryBufferService);
  });

  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `device-wire-${seq}-${newUuidV7()}`, email: `person-${seq}@example.com` },
    });
  };

  const reconcile = async (
    scope: VaultScope,
    connectionId: string,
    objects: readonly EnumeratedObject[],
  ): Promise<void> => {
    await ensureConnection(schema, scope, connectionId);
    const enumeration = aCompletedFullEnumeration(connectionId, objects);
    const outcome = await reconcileLive(reconciliation, schema, scope, enumeration);
    if (!outcome.reconciled) throw new Error(`the fixture's enumeration was refused: ${outcome.refusal}`);
  };

  // ── 1 & 2. POST /api/device/redeem, and the request the contract says to send ─────────────────────────

  it("redeem: the contract's request is accepted, and the contract parses the answer", async () => {
    const fixture = await enrol();
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
    const { code } = (await minted.json()) as { code: string };

    // Built through the schema rather than beside it: if the request shape were wrong, this body
    // would not be one the server accepts, and the `200` below is what says it is.
    const body = redeemRequestSchema.parse({ code, device_name: "a second laptop" });
    const response = await fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    expect(response.status).toBe(200);
    const parsed = redeemResponseSchema.parse(await response.json());
    expect(parsed.vault_id).toBe(fixture.scope.vaultId);
    expect(parsed.access_token.length).toBeGreaterThan(0);
  });

  it("redeem: a body in the prototype's shape is refused, so the old client cannot half-work", async () => {
    const fixture = await enrol();
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
    const { code } = (await minted.json()) as { code: string };

    // What the prototype's client sends: no `device_name`, and two fields nobody reads.
    const response = await fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, platform: "darwin", version: "0.1.2" }),
    });

    expect(response.status).toBe(400);
    expect(errorEnvelopeSchema.parse(await response.json()).error).toBe("validation_failed");
  });

  // ── 3. POST /api/device/pulse ─────────────────────────────────────────────────────────────────────────

  it("pulse: the contract's request is accepted and its response schema parses the answer", async () => {
    const fixture = await enrol();

    const response = await fixture.client.post(
      "/api/device/pulse",
      pulseRequestSchema.parse({ manifest_version: null, platform: "darwin", version: "9.9.9" }),
    );

    expect(response.status).toBe(200);
    const parsed = pulseResponseSchema.parse(await response.json());
    // A Device that has never synced is behind by definition, and the version it is told is the
    // one it sends back next time.
    expect(parsed.status).toBe("behind");
    expect(parsed.manifest_version).toBe("0");
    expect(parsed.refresh.state === "queued" || parsed.refresh.state === "running").toBe(true);
    expect(parsed.pulse_interval_seconds).toBeGreaterThan(0);
  });

  // ── 4. GET /api/device/manifest ───────────────────────────────────────────────────────────────────────

  it("manifest: every page parses, including the empty first one and the paginated ones", async () => {
    const fixture = await enrol();

    const empty = manifestPageSchema.parse(await (await fixture.client.get("/api/device/manifest")).json());
    expect(empty).toEqual({ items: [], next_cursor: null, manifest_version: "0" });

    const paths = ["fixture/a.md", "fixture/b.md", "fixture/c.md"];
    await reconcile(
      fixture.scope,
      newUuidV7(),
      paths.map((path, index) => anObject({ sourceObjectId: `object-${index}`, path, body: path })),
    );

    const first = manifestPageSchema.parse(await (await fixture.client.get("/api/device/manifest?limit=2")).json());
    expect(first.items).toEqual([
      { path: "fixture/a.md", content_hash: contentHashOf("fixture/a.md"), size_bytes: 12, kind: "note" },
      { path: "fixture/b.md", content_hash: contentHashOf("fixture/b.md"), size_bytes: 12, kind: "note" },
    ]);
    expect(first.next_cursor).not.toBeNull();

    const last = manifestPageSchema.parse(
      await (
        await fixture.client.get(`/api/device/manifest?limit=2&cursor=${encodeURIComponent(first.next_cursor ?? "")}`)
      ).json(),
    );
    expect(last.items.map((item) => item.path)).toEqual(["fixture/c.md"]);
    expect(last.next_cursor).toBeNull();
    expect(last.manifest_version).toBe("1");
  });

  // ── 5. POST /api/device/prepare ───────────────────────────────────────────────────────────────────────

  it("prepare: the contract's `{paths}` is accepted and all four outcomes parse", async () => {
    const fixture = await enrol();
    await reconcile(fixture.scope, newUuidV7(), [
      anObject({ sourceObjectId: "present", path: "fixture/present.md", body: "present" }),
      anObject({ sourceObjectId: "absent", path: "fixture/absent.md", body: "absent" }),
      anUnretrievableObject({ sourceObjectId: "big", path: "fixture/too-big.md" }),
    ]);
    await buffer.store(fixture.scope, contentHashOf("present"), new TextEncoder().encode("present"));

    const response = await fixture.client.post(
      "/api/device/prepare",
      prepareRequestSchema.parse({
        paths: ["fixture/present.md", "fixture/absent.md", "fixture/never-existed.md", "fixture/too-big.md"],
      }),
    );

    expect(response.status).toBe(200);
    const parsed = prepareResponseSchema.parse(await response.json());
    expect(parsed.results.map((result) => result.outcome)).toEqual(["available", "queued", "gone", "unretrievable"]);
    // ⚠ `gone` and `unretrievable` are the two the contract exists to keep apart: the first is a
    // Device's instruction to delete a local copy, the second is a file that still exists at the
    // Source. The verdict rides with the second and only the second.
    expect(parsed.results.map((result) => result.unretrievable_reason)).toEqual([
      undefined,
      undefined,
      undefined,
      "too_large",
    ]);
    expect(parsed.retry_after_seconds).toBeGreaterThan(0);
  });

  it("prepare: an all-available answer parses with a null interval — nothing to wait for", async () => {
    const fixture = await enrol();
    await reconcile(fixture.scope, newUuidV7(), [
      anObject({ sourceObjectId: "present", path: "fixture/present.md", body: "present" }),
    ]);
    await buffer.store(fixture.scope, contentHashOf("present"), new TextEncoder().encode("present"));

    const response = await fixture.client.post("/api/device/prepare", { paths: ["fixture/present.md"] });

    const parsed = prepareResponseSchema.parse(await response.json());
    expect(parsed.results).toEqual([{ path: "fixture/present.md", outcome: "available" }]);
    expect(parsed.retry_after_seconds).toBeNull();
  });

  // ── 6. GET /api/device/files/download ─────────────────────────────────────────────────────────────────

  it("download: bytes on the way out, and every refusal is an envelope the contract parses", async () => {
    const fixture = await enrol();
    await reconcile(fixture.scope, newUuidV7(), [
      anObject({ sourceObjectId: "present", path: "fixture/present.md", body: "present" }),
      anObject({ sourceObjectId: "absent", path: "fixture/absent.md", body: "absent" }),
    ]);
    await buffer.store(fixture.scope, contentHashOf("present"), new TextEncoder().encode("present"));

    const served = await fixture.client.get("/api/device/files/download?path=fixture%2Fpresent.md");
    const missing = await fixture.client.get("/api/device/files/download?path=fixture%2Fabsent.md");
    const unknown = await fixture.client.get("/api/device/files/download?path=fixture%2Fnever-existed.md");

    // The one route whose success carries no JSON at all: its contract is the four headers.
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("application/octet-stream");
    expect(await served.text()).toBe("present");

    // And a miss is `503` + `Retry-After`, never `410 content_purged` — which is why the client's
    // download must stop treating a 503 as a transport failure to retry.
    expect(missing.status).toBe(503);
    expect(Number(missing.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(errorEnvelopeSchema.parse(await missing.json()).error).toBe("content_unavailable");

    expect(unknown.status).toBe(404);
    expect(errorEnvelopeSchema.parse(await unknown.json()).error).toBe("not_found");
  });

  // ── 7 (of six). POST /api/device/revoke ────────────────────────────────────────────────────────

  it("revoke: the Device's own off switch answers the one field the contract declares", async () => {
    const fixture = await enrol();

    const response = await fixture.client.post("/api/device/revoke");

    expect(response.status).toBe(200);
    expect(revokeSelfResponseSchema.parse(await response.json())).toEqual({ revoked: true });
  });
});
