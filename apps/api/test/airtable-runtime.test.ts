import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { CredentialRenewalNotBuilt } from "../src/modules/ingestion/credential-renewal.js";
import { InMemoryReadProgress } from "../src/modules/ingestion/read-progress.js";
import { InMemoryRequestBudget } from "../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { defineAirtableSource } from "../src/modules/ingestion/sources/airtable/native-source.js";
import { airtableEntity } from "../src/modules/ingestion/sources/airtable/raw.js";
import { renderAirtableEntity } from "../src/modules/ingestion/sources/airtable/normalizer.js";
import { readStoring } from "./support/stored-read.js";
import { AIRTABLE_TEST_USER, AIRTABLE_TEST_BASE, AIRTABLE_TEST_RECORD, AIRTABLE_TEST_ACCESS_TOKEN, AIRTABLE_RECORD_ROUTE, AIRTABLE_COMMENT_ROUTE, startFakeAirtable } from "./support/fake-airtable.js";

/** Real Runtime, authenticated/budgeted HTTP and Exporter; no DB reconciliation or live OAuth. */
describe("native Airtable through SourceRuntime", () => {
  let fake: Awaited<ReturnType<typeof startFakeAirtable>>;
  let runtime: SourceRuntime;
  let providerAccountId: string;
  let clock: number;
  let abortDuringRead: AbortController | undefined;
  const connectionId = "airtable-test-connection";
  const scope = { vaultId: "airtable-test-vault" } as never;
  const read = (signal?: AbortSignal) => readStoring(runtime, scope, { connectionId, ...(signal ? { signal } : {}) });

  beforeEach(async () => {
    abortDuringRead = undefined;
    fake = await startFakeAirtable(() => abortDuringRead?.abort());
    clock = 0;
    providerAccountId = AIRTABLE_TEST_USER.id;
    const registry = new SourceRegistry();
    registry.register(defineAirtableSource(fake.origin));
    const connections = {
      find: async () => ({ id: connectionId, vaultId: "airtable-test-vault", sourceType: "airtable", pathName: "Airtable 1", accountLabel: "Airtable 1", config: {}, state: "active", providerAccountId, credentialOwnerId: null, connectedAt: new Date(), createdAt: new Date(), updatedAt: new Date() }),
      markNeedsReconnect: async () => undefined,
    };
    const credentials = { open: async () => sourceCredentialForTest({ connectionId, kind: "oauth2-refresh", secret: JSON.stringify({ accessToken: AIRTABLE_TEST_ACCESS_TOKEN, refreshToken: "synthetic-refresh" }) }) };
    const renewal = { renew: async () => { throw new CredentialRenewalNotBuilt("oauth2-refresh"); } };
    runtime = new SourceRuntime(registry, connections as never, credentials as never, new Exporter(),
      new InMemoryRequestBudget({ now: () => clock, sleep: async (ms) => { clock += ms; } }),
      new ExponentialBackoffRetryPolicy({ maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 }), renewal as never, new InMemoryReadProgress());
  });
  afterEach(async () => { await fake?.close(); });

  it("lands all five kinds over signed GET requests, but grants no deletion permit", async () => {
    const result = await read();
    expect(result.enumeration.result).toMatchObject({ outcome: "completed", coverage: "incremental" });
    expect(result.files.map((file) => file.object.kind)).toEqual(["user", "base", "table", "record", "comment"]);
    expect(result.skipped).toEqual([]);
    expect(Buffer.from(result.files[0]!.content!).toString("utf8")).toBe(renderAirtableEntity(airtableEntity({ kind: "user", item: AIRTABLE_TEST_USER, account: AIRTABLE_TEST_USER.id, connectionName: "Airtable 1" })));
    expect(result.files.every((file) => file.object.path.startsWith(`airtable/Airtable 1__${AIRTABLE_TEST_USER.id}/`))).toBe(true);
    expect(fake.calls.every((call) => call.method === "GET" && call.authorization === `Bearer ${AIRTABLE_TEST_ACCESS_TOKEN}`)).toBe(true);
  });
  it("re-reads changed cells and produces unchanged hashes for unchanged responses", async () => {
    const first = await read();
    const same = await read();
    expect(same.files.map((file) => file.object.contentHash)).toEqual(first.files.map((file) => file.object.contentHash));
    fake.reply(AIRTABLE_RECORD_ROUTE, { body: { records: [{ ...AIRTABLE_TEST_RECORD, fields: { ...AIRTABLE_TEST_RECORD.fields, Count: 10 } }] } });
    const changed = await read();
    expect(changed.files.find((file) => file.object.kind === "record")!.object.contentHash).not.toBe(first.files.find((file) => file.object.kind === "record")!.object.contentHash);
    expect(changed.files.find((file) => file.object.kind === "record")!.object.path).toBe(first.files.find((file) => file.object.kind === "record")!.object.path);
  });
  it("isolates a refused comment listing without fabricating deletion", async () => {
    fake.reply(AIRTABLE_COMMENT_ROUTE, { status: 403, body: { error: { type: "INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND" } } });
    const result = await read();
    expect(result.enumeration.result).toMatchObject({ outcome: "completed", coverage: "incremental" });
    expect(result.files.map((file) => file.object.kind)).toEqual(["user", "base", "table", "record"]);
    expect(result.skipped.map((item) => item.outcome.kind)).toEqual(["forbidden"]);
  });
  it("treats an empty accessible-bases response as upsert-only, not proof of absence", async () => {
    fake.reply("/v0/meta/bases", { body: { bases: [] } });
    const result = await read();
    expect(result.enumeration.result).toMatchObject({ outcome: "completed", coverage: "incremental" });
    expect(result.files.map((file) => file.object.kind)).toEqual(["user"]);
  });
  it("does not complete a failed base listing", async () => {
    fake.reply("/v0/meta/bases", { status: 503, body: { message: "private-provider-body" } });
    const result = await read();
    expect(result.enumeration.result.outcome).toBe("failed");
    expect(JSON.stringify(result)).not.toContain("private-provider-body");
  });
  it("rejects an account mismatch without reading the other account's bases", async () => {
    providerAccountId = "usrOther";
    const result = await read();
    expect(result.enumeration.result.outcome).toBe("failed");
    expect(fake.calls.some((call) => call.url.pathname.includes(AIRTABLE_TEST_BASE.id))).toBe(false);
    expect(result.files).toEqual([]);
  });
  it("stops a running read when its outer signal is cancelled", async () => {
    const controller = new AbortController();
    abortDuringRead = controller;
    const result = await read(controller.signal);
    expect(result.enumeration.result.outcome).toBe("failed");
    expect(fake.calls).toHaveLength(1);
    expect(result.files).toEqual([]);
  });
});
