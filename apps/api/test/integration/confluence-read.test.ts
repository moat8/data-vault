import { afterAll, beforeAll, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { ConfluenceConfig } from "../../src/modules/ingestion/sources/confluence/config.js";
import { defineConfluenceSource } from "../../src/modules/ingestion/sources/confluence/confluence.js";
import type { ConfluenceRaw } from "../../src/modules/ingestion/sources/confluence/normalizer.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { CONFLUENCE_TEST_ACCESS_TOKEN, CONFLUENCE_TEST_ACCOUNT, CONFLUENCE_TEST_CLOUD, type FakeConfluenceContent, startFakeConfluence } from "../support/fake-confluence.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/** Real lifecycle/Refresh/Runtime/transport/Manifest; a synthetic Confluence, not the live one. */
describeIntegration("native experimental Confluence manifest", () => {
  const schema = useIntegrationSchema();
  const sourceType = "confluence-under-test";
  /** The same Source with `experimental` off — the contrast for what the flag withholds. */
  const promotedType = "confluence-promoted-under-test";
  let api: TestApi;
  let google: FakeGoogle;
  let fake: Awaited<ReturnType<typeof startFakeConfluence>>;
  const t0 = Date.parse("2026-11-11T15:00:00Z");
  const next = 2 * 60 * 60 * 1000 + 60_000;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeConfluence();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    register(sourceType, true);
    register(promotedType, false);
  }, 60_000);
  afterAll(async () => { await api?.close(); await fake?.close(); await google?.close(); });

  function register(key: string, experimental: boolean) {
    const real = { ...defineConfluenceSource(fake.origin), experimental };
    const inner = real.extractor as CensusExtractor<ConfluenceConfig, ConfluenceRaw>;
    const extractor: CensusExtractor<ConfluenceConfig, ConfluenceRaw> = {
      census: inner.census,
      fetchObject: async (session, context, ref) => ({ ...(await inner.fetchObject(session, context, ref)), sourceType: key }),
    };
    api.app.get(SourceRegistry).register({ ...real, sourceType: key, extractor, instructions: undefined } as SourcePlugin);
  }

  async function connected(type = sourceType) {
    api.resetRegistrationLimit();
    const account = await createTestAccount({ api, google, schema, identity: { sub: `confluence-${newUuidV7()}`, email: `confluence-${newUuidV7()}@example.test` } });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const started = await lifecycle.beginConnect(account.scope, { sourceType: type, typedName: "Confluence 1", config: { selection: [] } });
    await lifecycle.completeConnect(account.scope, started.id, { providerAccountId: CONFLUENCE_TEST_ACCOUNT, accountName: "Amelia Hart", nameEntersPath: { orElse: "Confluence" }, credentialOwnerId: null,
      credential: { kind: "oauth2-refresh", secret: JSON.stringify({ accessToken: CONFLUENCE_TEST_ACCESS_TOKEN, refreshToken: "synthetic-refresh", clientId: "synthetic-client", clientSecret: "synthetic-secret" }) } });
    return account.scope;
  }
  async function readAt(scope: VaultScope, at: number) {
    await api.app.get(PulseService).pulse(scope, { manifestVersion: null }, new Date(at));
    expect(await readVault(api.app.get(RefreshService), scope, new Date(at))).toMatchObject({ kind: "refreshed", connections: 1, failedReads: 0, skippedByInterval: 0 });
  }
  async function rows(scope: VaultScope, type = sourceType) {
    return (await schema.query<{ source_object_id: string; path: string; content_hash: string }>("select source_object_id, path, content_hash from manifest_files where vault_id = $1 and source_type = $2 order by path", [scope.vaultId, type])).rows;
  }
  const page: FakeConfluenceContent = { kind: "page", id: "65537", title: "Onboarding", version: 1, text: "Read the handbook." };
  const post: FakeConfluenceContent = { kind: "blogpost", id: "70001", title: "Release notes", version: 1, text: "Shipped." };
  const singles = () => fake.calls.filter((call) => /\/(pages|blogposts)\/\d+$/.test(call.url.pathname)).length;

  /** The page leaves the listing while the blog post stays — so the census is complete — and its row is what is left to look at. */
  async function pageLeaves(type: string) {
    const scope = await connected(type);
    fake.setContents([page, post]);
    await readAt(scope, t0);
    expect((await rows(scope, type)).map((row) => row.source_object_id)).toHaveLength(2);
    fake.setContents([post]);
    await readAt(scope, t0 + next);
    return (await rows(scope, type)).map((row) => row.source_object_id).sort();
  }

  it("lands a page and a blog post, re-reads only what changed, at the same path", async () => {
    const scope = await connected();
    fake.setContents([page, post]);
    await readAt(scope, t0);
    const first = await rows(scope);
    const folder = `confluence/Amelia Hart__${CONFLUENCE_TEST_ACCOUNT.replace(":", "_")}/acme/ENG`;
    expect(first.map(({ source_object_id, path }) => ({ source_object_id, path }))).toEqual([
      { source_object_id: `${CONFLUENCE_TEST_CLOUD}:70001`, path: `${folder}/blog/Release notes__${CONFLUENCE_TEST_CLOUD}_70001.md` },
      { source_object_id: `${CONFLUENCE_TEST_CLOUD}:65537`, path: `${folder}/pages/Onboarding__${CONFLUENCE_TEST_CLOUD}_65537.md` },
    ]);

    const before = singles();
    await readAt(scope, t0 + next);
    expect(singles()).toBe(before);
    expect(await rows(scope)).toEqual(first);

    fake.setContents([{ ...page, version: 2, text: "Read the new handbook." }, post]);
    await readAt(scope, t0 + 2 * next);
    expect(singles()).toBe(before + 1);
    const second = await rows(scope);
    expect(second[1]!.path).toBe(first[1]!.path);
    expect(second[1]!.content_hash).not.toBe(first[1]!.content_hash);
    expect(second[0]).toEqual(first[0]);
  }, 60_000);

  it("keeps a page's file when it leaves a listing that still names another, while experimental", async () => {
    expect(await pageLeaves(sourceType)).toEqual([`${CONFLUENCE_TEST_CLOUD}:65537`, `${CONFLUENCE_TEST_CLOUD}:70001`]);
  }, 60_000);

  it("deletes that file once experimental is off — the flag, not the listing, kept it", async () => {
    expect(await pageLeaves(promotedType)).toEqual([`${CONFLUENCE_TEST_CLOUD}:70001`]);
  }, 60_000);
});
