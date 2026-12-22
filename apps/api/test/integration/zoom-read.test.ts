import { afterAll, beforeAll, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineZoomSource } from "../../src/modules/ingestion/sources/zoom/native-source.js";
import type { ZoomMeetingRaw } from "../../src/modules/ingestion/sources/zoom/normalizer.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { ZOOM_TEST_ACCESS_TOKEN, ZOOM_TEST_USER, startFakeZoom } from "../support/fake-zoom.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/** Real lifecycle/Refresh/Runtime/transport/Manifest; a synthetic Zoom, not the live one. */
describeIntegration("native experimental Zoom manifest", () => {
  const schema = useIntegrationSchema();
  const sourceType = "zoom-under-test";
  /** The same Source with `experimental` off — the contrast for what the flag withholds. */
  const promotedType = "zoom-promoted-under-test";
  let api: TestApi;
  let google: FakeGoogle;
  let fake: Awaited<ReturnType<typeof startFakeZoom>>;
  const t0 = Date.parse("2026-11-10T15:00:00Z");
  const next = 6 * 60 * 60 * 1000 + 60_000;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeZoom();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    register(sourceType, true);
    register(promotedType, false);
  }, 60_000);

  function register(key: string, experimental: boolean) {
    const real = { ...defineZoomSource(fake.origin, [], () => t0), experimental };
    const inner = real.extractor as CensusExtractor<Record<string, never>, ZoomMeetingRaw>;
    const extractor: CensusExtractor<Record<string, never>, ZoomMeetingRaw> = {
      census: inner.census,
      fetchObject: async (session, context, ref) => ({ ...(await inner.fetchObject(session, context, ref)), sourceType: key }),
    };
    api.app.get(SourceRegistry).register({
      ...real, sourceType: key, extractor, instructions: undefined,
    } as SourcePlugin);
  }
  afterAll(async () => { await api?.close(); await fake?.close(); await google?.close(); });

  const meeting = (status: string) => ({
    uuid: "kq3/xYZ+ab==", id: 81234567890, topic: "Weekly sync", start_time: "2026-11-10T13:26:03Z", duration: 30,
    recording_files: [
      { id: "f-mp4", file_type: "MP4", status: "completed", file_size: 9_000_000, download_url: `${fake.origin}/rec/download/mp4` },
      { id: "f-vtt", file_type: "TRANSCRIPT", status, file_size: 2_048, download_url: `${fake.origin}/rec/download/vtt` },
    ],
  });

  async function connected(type = sourceType) {
    api.resetRegistrationLimit();
    const account = await createTestAccount({ api, google, schema, identity: { sub: `zoom-${newUuidV7()}`, email: `zoom-${newUuidV7()}@example.test` } });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const started = await lifecycle.beginConnect(account.scope, { sourceType: type, typedName: "Zoom 1", config: {} });
    await lifecycle.completeConnect(account.scope, started.id, { providerAccountId: ZOOM_TEST_USER.id, accountName: ZOOM_TEST_USER.email, nameEntersPath: { orElse: "Zoom" }, credentialOwnerId: null,
      credential: { kind: "oauth2-refresh", secret: JSON.stringify({ accessToken: ZOOM_TEST_ACCESS_TOKEN, refreshToken: "synthetic-refresh", clientId: "synthetic-client", clientSecret: "synthetic-secret" }) } });
    return account.scope;
  }
  async function readAt(scope: VaultScope, at: number) {
    await api.app.get(PulseService).pulse(scope, { manifestVersion: null }, new Date(at));
    expect(await readVault(api.app.get(RefreshService), scope, new Date(at))).toMatchObject({ kind: "refreshed", connections: 1, failedReads: 0, skippedByInterval: 0 });
  }
  async function rows(scope: VaultScope, type = sourceType) {
    return (await schema.query<{ source_object_id: string; path: string; content_hash: string }>("select source_object_id, path, content_hash from manifest_files where vault_id = $1 and source_type = $2", [scope.vaultId, type])).rows;
  }
  /** Meeting B leaves the listing while A stays listed — so the census is complete — and B's row is what is left to look at. */
  async function bLeaves(type: string) {
    const scope = await connected(type);
    const a = meeting("completed");
    const b = { ...a, uuid: "bb2/second==", start_time: "2026-11-09T10:00:00Z" };
    fake.setMeetings([a, b]);
    await readAt(scope, t0);
    expect((await rows(scope, type)).map((row) => row.source_object_id).sort()).toEqual(["2026-11-09_bb2/second==", "2026-11-10_kq3/xYZ+ab=="]);
    fake.setMeetings([a]);
    await readAt(scope, t0 + next);
    return (await rows(scope, type)).map((row) => row.source_object_id).sort();
  }

  it("lands a recorded meeting, re-reads it when its transcript finishes, and deletes nothing while experimental", async () => {
    const scope = await connected();
    fake.setMeetings([meeting("processing")]);
    await readAt(scope, t0);
    const first = await rows(scope);
    expect(first).toEqual([{ source_object_id: "2026-11-10_kq3/xYZ+ab==", path: "zoom/amelia@example.test__zUsr4kQ9bT2x/2026/11/Weekly sync__2026-11-10_kq3_xYZ+ab==.md", content_hash: expect.any(String) }]);
    expect(fake.calls.some((call) => call.url.pathname.startsWith("/rec/download/"))).toBe(false);

    fake.setMeetings([meeting("completed")]);
    await readAt(scope, t0 + next);
    const second = await rows(scope);
    expect(second).toHaveLength(1);
    expect(second[0]!.path).toBe(first[0]!.path);
    expect(second[0]!.content_hash).not.toBe(first[0]!.content_hash);
    const downloads = fake.calls.filter((call) => !call.url.pathname.startsWith("/v2/"));
    expect(downloads.map((call) => call.url.pathname)).toEqual(["/rec/download/vtt", "/signed/vtt.vtt"]);

    fake.setMeetings([]);
    await readAt(scope, t0 + 2 * next);
    expect(await rows(scope)).toEqual(second);
  }, 60_000);

  it("keeps a meeting's file when it leaves a listing that still names another", async () => {
    expect(await bLeaves(sourceType)).toEqual(["2026-11-09_bb2/second==", "2026-11-10_kq3/xYZ+ab=="]);
  }, 60_000);

  it("deletes that file once experimental is off — the flag, not the listing, kept it", async () => {
    expect(await bLeaves(promotedType)).toEqual(["2026-11-10_kq3/xYZ+ab=="]);
  }, 60_000);
});
