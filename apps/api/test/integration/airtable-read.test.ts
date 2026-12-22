import { afterAll, beforeAll, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { Extractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { resumable } from "../../src/modules/ingestion/resumable.js";
import type { AirtableRaw } from "../../src/modules/ingestion/sources/airtable/raw.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineAirtableSource } from "../../src/modules/ingestion/sources/airtable/native-source.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { AIRTABLE_TEST_USER, AIRTABLE_TEST_RECORD, AIRTABLE_TEST_ACCESS_TOKEN, AIRTABLE_RECORD_ROUTE, startFakeAirtable } from "../support/fake-airtable.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/** Real lifecycle/Refresh/Runtime/Manifest reconciliation; documented fake REST, not live Airtable. */
describeIntegration("native experimental Airtable manifest", () => {
  const schema = useIntegrationSchema();
  const sourceType = "airtable-under-test";
  let api: TestApi;
  let google: FakeGoogle;
  let fake: Awaited<ReturnType<typeof startFakeAirtable>>;
  const t0 = Date.parse("2026-10-13T10:00:00Z");
  const next = 6 * 60 * 60 * 1000 + 60_000;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeAirtable();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    const real = defineAirtableSource(fake.origin);
    const extractor: Extractor<Record<string, never>, AirtableRaw> = { enumerate: (session, context) => resumable((async function* () {
      const iterator = real.extractor.enumerate!(session, context)[Symbol.asyncIterator]();
      try {
        for (;;) {
          let step;
          try { step = await iterator.next(); }
          catch (error) { yield { kind: "skip" as const, error }; continue; }
          if (step.done) return;
          yield { kind: "entity" as const, entity: { ...step.value, sourceType } };
        }
      } finally { await iterator.return?.(); }
    })()) };
    api.app.get(SourceRegistry).register({
      ...real, sourceType, extractor,
      budget: Object.fromEntries(Object.entries(real.budget).map(([host, lane]) => [host, { ...lane, refillPerMinute: lane.refillPerMinute * 100 }])),
    } as SourcePlugin);
  }, 60_000);
  afterAll(async () => { await api?.close(); await fake?.close(); await google?.close(); });

  async function connected() {
    api.resetRegistrationLimit();
    const account = await createTestAccount({ api, google, schema, identity: { sub: `airtable-${newUuidV7()}`, email: `airtable-${newUuidV7()}@example.test` } });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const started = await lifecycle.beginConnect(account.scope, { sourceType, typedName: "Airtable 1", config: {} });
    await lifecycle.completeConnect(account.scope, started.id, { providerAccountId: AIRTABLE_TEST_USER.id, accountName: AIRTABLE_TEST_USER.email, nameEntersPath: { orElse: "Airtable" }, credentialOwnerId: null,
      credential: { kind: "oauth2-refresh", secret: JSON.stringify({ accessToken: AIRTABLE_TEST_ACCESS_TOKEN, refreshToken: "synthetic-refresh", clientId: "synthetic-client", clientSecret: "synthetic-secret" }) } });
    return account.scope;
  }
  async function readAt(scope: VaultScope, at: number) {
    await api.app.get(PulseService).pulse(scope, { manifestVersion: null }, new Date(at));
    expect(await readVault(api.app.get(RefreshService), scope, new Date(at))).toMatchObject({ kind: "refreshed", connections: 1, failedReads: 0, skippedByInterval: 0 });
  }
  async function rows(scope: VaultScope) {
    return (await schema.query<{ source_object_id: string; kind: string; path: string; content_hash: string }>("select source_object_id, kind, path, content_hash from manifest_files where vault_id = $1 and source_type = $2 order by kind", [scope.vaultId, sourceType])).rows;
  }
  it("updates the existing identity and keeps prior rows when accessible bases disappear", async () => {
    const scope = await connected();
    await readAt(scope, t0);
    const first = await rows(scope);
    expect(first).toHaveLength(5);
    const original = first.find((row) => row.kind === "record")!;
    fake.reply(AIRTABLE_RECORD_ROUTE, { body: { records: [{ ...AIRTABLE_TEST_RECORD, fields: { ...AIRTABLE_TEST_RECORD.fields, Count: 10 } }] } });
    await readAt(scope, t0 + next);
    const second = await rows(scope);
    expect(second).toHaveLength(5);
    const updated = second.find((row) => row.kind === "record")!;
    expect(updated.source_object_id).toBe(original.source_object_id);
    expect(updated.path).toBe(original.path);
    expect(updated.content_hash).not.toBe(original.content_hash);
    fake.reply("/v0/meta/bases", { body: { bases: [] } });
    await readAt(scope, t0 + 2 * next);
    expect(await rows(scope)).toEqual(second);
  }, 60_000);
});
