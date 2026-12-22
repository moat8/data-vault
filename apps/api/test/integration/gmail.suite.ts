import { GMAIL_THREAD_KIND } from "../../src/modules/ingestion/sources/gmail/raw.js";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { catalogResponseSchema, connectWithTokenResponseSchema, createConnectionResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, expect } from "vitest";
import { describe, it, splitDescribe } from "../support/test-parts.js";
import { sql } from "drizzle-orm";
import { defineSlackSource } from "../../src/modules/ingestion/sources/slack/slack.js";
import type { CensusExtractor } from "../../src/modules/ingestion/source-plugin.js";
import type { SlackConfig } from "../../src/modules/ingestion/sources/slack/config.js";
import type { SlackRaw } from "../../src/modules/ingestion/sources/slack/raw.js";
import { startFakeSlack } from "../support/fake-slack.js";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { GMAIL_SOURCE_TYPE } from "../../src/modules/ingestion/sources/gmail/config.js";
import { defineGmailSource } from "../../src/modules/ingestion/sources/gmail/gmail.js";
import { refreshWith, quickLadder } from "../support/bounded-refresh.js";
import { gmailExtractor } from "../../src/modules/ingestion/sources/gmail/extractor.js";
import type { Converted, Refused } from "../../src/platform/converter/index.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { aConnection, reconcileLive } from "../support/connection-fixture.js";
import { aCompletedFullEnumeration, aCompletedPartialEnumeration, anObject } from "../support/enumeration.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled, withPrepareQueue } from "../support/queue.js";
import { type FakeGmail, startFakeGmail } from "../support/fake-gmail.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeSourceProvider, startFakeSourceProvider } from "../support/fake-source-provider.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Gmail, end to end: connect → census → export → Manifest → Buffer → a Device's disk → a quiet
 * pulse that costs one call → a reply that re-renders one file → a deletion.**
 *
 * Everything in that sentence is the real component. The OAuth hop is the real `/api/oauth/callback`
 * against a provider that genuinely enforces PKCE S256; the read is `RefreshConsumer` →
 * `RefreshService` → `SourceRuntime` → this plugin's Extractor; the paths are the real `Exporter`'s;
 * the deletion is `ReconciliationService` behind its coverage gate. Only *Google* is fake, and
 * `support/fake-gmail.ts` says exactly what that leaves unproven.
 *
 * ## The half `gmail-source.test.ts` cannot reach, and it is the reason this file exists
 *
 * That harness has no database, so `SourceRuntime.#storedVersions` answers an empty map, every
 * census entry compares unequal and **every named thread is fetched** — the *"expensive rather than
 * wrong"* degradation the runtime declares. Here `manifest_files.source_version` is a real column, so
 * the version diff is real, and three claims become observable that are otherwise only arguments:
 * **a quiet pulse costs one call and writes nothing**, **a reply re-renders exactly one file**, and
 * **a conversation moved to the bin leaves the Vault on the first pulse the floor allows**.
 *
 * ## The two overrides this file makes, and why neither is cheating
 *
 * 1. **The plugin is built against the fake mailbox's endpoints.** That parameter exists in
 *    `gmail.ts` for this reason and it says so: an Extractor nailed to `gmail.googleapis.com` would
 *    ship with its census walk, its draft subtraction and its oversized-thread repair never once
 *    executed.
 * 2. **It is registered under its own `sourceType`, with the fake provider's OAuth endpoints.**
 *    `SourceCatalog` already registered the *real* Gmail plugin. and a second registration under the
 *    same key is a `DuplicateSourceType`, correctly. So the copy under test takes a key of its own.
 *    Every Entity is stamped with that same scoped test key; paths still use the production `gmail/` layout.
 */

const SOURCE_CLIENT_ID = "test-source-client";
const SOURCE_CLIENT_SECRET = "test-source-secret";
/** The key the copy under test registers under — see the header. */
const GMAIL_UNDER_TEST = "gmail_under_test";

const MAILBOX = "person@example.test";
const WORK_THREAD = "gmail/person@example.test/2026/08/Q3 plan__t-work.md";
const RECIPES_THREAD = "gmail/person@example.test/2026/08/Sourdough__t-recipes.md";

interface ManifestLine {
  readonly path: string;
  readonly content_hash: string;
  readonly size_bytes: number;
  readonly kind: string;
}

interface ManifestPage {
  readonly items: ManifestLine[];
  readonly next_cursor: string | null;
  readonly manifest_version: string;
}

describeIntegration("Gmail, end to end", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let provider: FakeSourceProvider;
  let gmail: FakeGmail;
  let api: TestApi;
  const conversions: string[] = [];
  let convert: (name: string) => Promise<Converted | Refused> = async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "# Converted document" }] });

  const converter = { convert: async (input: { name: string }) => { conversions.push(input.name); return convert(input.name); } };

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    provider = await startFakeSourceProvider({ clientId: SOURCE_CLIENT_ID, clientSecret: SOURCE_CLIENT_SECRET });
    gmail = await startFakeGmail();
    // A whole mailbox in one page: the pagination edges — and the buffer-then-emit digest that needs
    // them — are `gmail-read.test.ts`'s.
    gmail.pageSize = 100;

    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { GOOGLE_SOURCE_CLIENT_ID: SOURCE_CLIENT_ID, GOOGLE_SOURCE_CLIENT_SECRET: SOURCE_CLIENT_SECRET },
    });

    const real = defineGmailSource(gmail.endpoints, converter);
    const extractor = gmailExtractor(gmail.endpoints, converter);
    api.app.get(SourceRegistry).register({
      ...real,
      sourceType: GMAIL_UNDER_TEST,
      instructions: undefined,
      extractor: {
        ...extractor,
        fetchObject: async (...args: Parameters<typeof extractor.fetchObject>) => ({ ...(await extractor.fetchObject(...args)), sourceType: GMAIL_UNDER_TEST }),
        fetchParent: async function* (...args: Parameters<NonNullable<typeof extractor.fetchParent>>) {
          for await (const event of extractor.fetchParent!(...args)) yield event.kind === "entity"
            ? { ...event, entity: { ...event.entity, sourceType: GMAIL_UNDER_TEST } } : event;
        },
      },
      // The OAuth endpoints are the only thing pointed away from Google that `gmail.ts` does not
      // parameterise, because nothing but a test would ever want them elsewhere. `apiHosts` is
      // untouched: the token exchange goes through `oauth-token-endpoint.ts`'s own `fetch` rather
      // than through the budgeted transport, so the issuer is deliberately not a host this Source
      // may otherwise reach.
      authKind: {
        ...real.authKind,
        authorizationEndpoint: `${provider.url}/authorize`,
        tokenEndpoint: `${provider.url}/token`,
      },
    } as SourcePlugin);

    expect(api.app.get(RefreshConsumer).start()).toBe(true);

    seedMailbox();
  }, 60_000);

  afterAll(async () => {
    if (api) await readsSettled(api.queuePrefix);
    await api?.close();
    await gmail?.close();
    await provider?.close();
    await google?.close();
  });

  /**
   * Two conversations that are objects, one spam and one in the bin. The exclusions are seeded as
   * ordinary labels because that is what they are at Google — trashing is a label change and nothing
   * else, so `includeSpamTrash=false` is the only thing standing between a binned mail and the Vault.
   */
  function seedMailbox(): void {
    gmail.deliver({ id: "m-1", threadId: "t-work", from: "ann@example.test", to: MAILBOX, subject: "Q3 plan", text: "ship the thing\n" });
    gmail.deliver({ id: "m-2", threadId: "t-work", from: MAILBOX, to: "ann@example.test", subject: "Re: Q3 plan", text: "agreed\n" });
    gmail.deliver({ id: "m-3", threadId: "t-recipes", from: "sam@example.test", to: MAILBOX, subject: "Sourdough", text: "the starter\n" });
    gmail.deliver({ id: "m-spam", threadId: "t-spam", labelIds: ["SPAM"], from: "bad@example.test", subject: "You won" });
    gmail.deliver({ id: "m-binned", threadId: "t-binned", labelIds: ["TRASH"], from: "old@example.test", subject: "Old" });
  }

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `gmail-${seq}-${newUuidV7()}`, email: `gmail-${seq}@example.com` },
    });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  /** The browser's two hops, played by hand: the provider's `/authorize`, then the callback. */
  const connect = async (fixture: TestAccountFixture, selection: string[]): Promise<string> => {
    const created = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
      source_type: GMAIL_UNDER_TEST,
      config: { selection },
    });
    expect(created.status).toBe(201);
    const body = createConnectionResponseSchema.parse(await created.json());

    // The per-flow cookie `POST /connections` sets: a flow is bound to the browser that started it.
    const flowCookie = created.headers.getSetCookie().find((one) => one.startsWith("session_connect="));
    expect(flowCookie).toBeDefined();

    const authorized = await fetch(body.authorize_url, { redirect: "manual" });
    expect(authorized.status).toBe(302);
    const landed = new URL(authorized.headers.get("location") ?? "");
    const callback = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, {
      redirect: "manual",
      headers: { cookie: (flowCookie as string).split(";")[0] as string },
    });
    expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${body.connection_id}?connect=ok&vault=${fixture.scope.vaultId}`);

    return body.connection_id;
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestOnceItHas = async (fixture: TestAccountFixture, files: number, afterVersion?: string): Promise<ManifestPage> => {
    const deadline = Date.now() + 40_000;
    for (;;) {
      const response = await fixture.client.get("/api/device/manifest");
      expect(response.status).toBe(200);
      const page = (await response.json()) as ManifestPage;
      // A page may safely carry an older version when reconciliation commits between its queries.
      if (page.items.length === files && page.manifest_version !== "0" &&
          (afterVersion === undefined || BigInt(page.manifest_version) > BigInt(afterVersion))) return page;
      if (Date.now() > deadline) {
        throw new Error(
          `the Manifest holds ${page.items.length} file(s), wanted ${files}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  /** Pulses and waits for the refresh to land, for the reads that produce no Manifest change at all. */
  const pulseAndWait = async (fixture: TestAccountFixture): Promise<void> => {
    await pulse(fixture);
    await readsSettled(api.queuePrefix);
  };

  /**
   * **Five minutes of wall clock, without the wall clock**.
   * Gmail now declares `{floorMs: 300_000, passMultiple: 0}`, and `RefreshService` compares it
   * against the *later* of `last_read_at` and `last_read_failed_at` — so a second pulse inside the
   * floor is skipped and reads nothing at all, not even the quiescence probe. Moving the stamps
   * back, rather than waiting or forcing a full read, is the honest way past it [`slack.test.ts`'s
   * `ageTheLastAttempt` argues why].
   */
  const ageTheLastAttempt = async (connectionId: string): Promise<void> => {
    await schema.query(
      `update connections
          set last_read_at = last_read_at - interval '2 hours',
              last_read_failed_at = last_read_failed_at - interval '2 hours'
        where id = $1`,
      [connectionId],
    );
  };

  // ── The walk ─────────────────────────────────────────────────────────────────────────────────

  describe("connect → census → export → Manifest → Buffer → the Device's disk", () => {
    it("is one path with no stub in it but Google itself", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      // ⚠⚠ **Neither name column holds anything, and no row anywhere holds the string `Gmail`**. Gmail's account is the mailbox and is readable,
      // so nothing is typed and `providerAccount` answers no name; its files are filed under the
      // address, so no folder of its carries a name either. The card's first line is the *type*,
      // which comes from the registry — and it used to come from here, because the connect form sent
      // the catalog's own name for the Source type and this row stored it.
      const { rows: named } = await schema.query<{ path_name: string | null; account_label: string | null }>(
        "select path_name, account_label from connections where id = $1",
        [connectionId],
      );
      expect(named[0]).toEqual({ path_name: null, account_label: null });
      const { rows: ours } = await schema.query<{ n: string }>(
        "select count(*)::text as n from connections where path_name = 'Gmail' or account_label = 'Gmail'",
      );
      expect(ours[0]?.n).toBe("0");

      await pulse(fixture);
      const page = await manifestOnceItHas(fixture, 2);

      // ⚠ **One file per conversation, under the mailbox's own address**. The
      // address segment exists because two Gmail Connections in one Vault are structurally permitted,
      // and a Gmail thread id is documented unique only *within* a mailbox. Spam and the bin are
      // absent — outside the corpus rather than skipped, which is what keeps this read's deletion
      // permit.
      expect(page.items.map((item) => item.path).sort()).toEqual([WORK_THREAD, RECIPES_THREAD]);
      // A Device is served four fields and no more — no subject, no permalink, no source timestamps. The path carries the subject, and that is the point of it.
      expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(["content_hash", "kind", "path", "size_bytes"]);
      expect(page.items.map((item) => item.kind)).toEqual(["email_thread", "email_thread"]);

      const work = page.items.find((item) => item.path === WORK_THREAD);
      if (!work) throw new Error("the Q3 plan thread is not in the Manifest");

      const download = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(work.path)}`);
      expect(download.status).toBe(200);
      const bytes = Buffer.from(await download.arrayBuffer());
      const text = bytes.toString("utf8");

      // The whole conversation in one file, oldest message first, with the front matter that states
      // its own path's input.
      expect(text).toContain("moat8_kind: email_thread");
      expect(text).toContain(`moat8_mailbox: "${MAILBOX}"`);
      expect(text).toContain("# Q3 plan");
      expect(text.indexOf("ship the thing")).toBeLessThan(text.indexOf("agreed"));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(work.content_hash);
      expect(bytes.byteLength).toBe(work.size_bytes);
    }, 90_000);

    /**
     * ⚠⚠ **The quiescence token, end to end**.
     *
     * This is the claim the whole cursor exists for and the one that cannot be made anywhere else:
     * with a real `connections.cursor` column, an unchanged mailbox's pulse **declines to census** —
     * one call, one unit, no listing, no fetch, no row written and no `manifest_version` bump. The
     * arithmetic behind it is finding 2's: a census of a large mailbox is ~8 000 *declared* units, and
     * at a 45-second pulse a Connection that censused every time could never catch up with its own
     * refill.
     */
    it("⚠⚠ declines to census on an unchanged pulse, and writes nothing at all", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      await pulse(fixture);
      const first = await manifestOnceItHas(fixture, 2);

      const rowsNow = async (): Promise<{ path: string; source_version: string | null; updated_at: Date }[]> =>
        (
          await schema.query<{ path: string; source_version: string | null; updated_at: Date }>(
            "select path, source_version, updated_at from manifest_files where connection_id = $1 order by path",
            [connectionId],
          )
        ).rows;

      const before = await rowsNow();
      // **The column the diff reads**, populated by the census entry that caused each fetch — Gmail's
      // is a digest of the thread's sorted message ids [`extractor.ts`, `gmailThreadVersion`]. A null
      // here would make every census call every conversation changed, for ever.
      expect(before.every((row) => row.source_version !== null)).toBe(true);

      // And the token itself, which is `users.getProfile().historyId` and never the newest message's.
      const { rows: stored } = await schema.query<{ cursor: string | null }>("select cursor from connections where id = $1", [
        connectionId,
      ]);
      expect(stored[0]?.cursor).toBe(`gmail-renderer-v3:${gmail.historyId}`);

      const marker = gmail.requests.length;
      // Past the floor  — otherwise the connection is skipped before the
      // Source Runtime is entered at all, and not even the quiescence probe below is made.
      await ageTheLastAttempt(connectionId);
      await pulseAndWait(fixture);

      // ⚠ **No listing and no thread fetch in the whole window.** Written as *every request was a
      // profile* rather than *exactly one request*, because this fake mailbox is shared by every test
      // in the file and another Vault's read may land in the same window — what must be absent is any
      // `messages.list` or `threads.get`, which is the decline.
      const during = gmail.requests.slice(marker);
      expect(during.length).toBeGreaterThan(0);
      expect(during.every((path) => path.endsWith("/profile"))).toBe(true);

      const unchanged = (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;
      expect(unchanged.manifest_version).toBe(first.manifest_version);
      // Row for row, byte for byte: nothing was re-fetched and nothing was re-written.
      expect(await rowsNow()).toEqual(before);
    }, 120_000);

    /**
     * ⚠⚠ **The version diff, where it is real: a reply re-renders exactly one file.**
     *
     * `gmail-source.test.ts` proves the diff's *input* — that a reply moves one thread's version and
     * no other's — and can prove no more, because with no database every version compares unequal.
     * Here the column exists, so the claim is the product's: one conversation's bytes are rewritten
     * and the other's row is not touched at all.
     */
    it("⚠⚠ re-renders exactly one conversation when a reply is delivered", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      await pulse(fixture);
      await manifestOnceItHas(fixture, 2);

      const rowsNow = async (): Promise<{ path: string; content_hash: string | null; source_version: string | null; updated_at: Date }[]> =>
        (
          await schema.query<{ path: string; content_hash: string | null; source_version: string | null; updated_at: Date }>(
            "select path, content_hash, source_version, updated_at from manifest_files where connection_id = $1 order by path",
            [connectionId],
          )
        ).rows;

      const before = await rowsNow();
      gmail.deliver({ id: "m-reply", threadId: "t-work", from: "ann@example.test", to: MAILBOX, subject: "Re: Q3 plan", text: "one more thing\n" });

      // Past the floor  — see `ageTheLastAttempt`.
      await ageTheLastAttempt(connectionId);
      await pulseAndWait(fixture);
      const after = await rowsNow();

      const workBefore = before.find((row) => row.path === WORK_THREAD);
      const workAfter = after.find((row) => row.path === WORK_THREAD);
      const recipesBefore = before.find((row) => row.path === RECIPES_THREAD);
      const recipesAfter = after.find((row) => row.path === RECIPES_THREAD);

      // The reply moved this thread's digest, so it was fetched and re-rendered — same path, new
      // bytes, new version. A thread is the object, so the reply lands *inside* the existing file
      // rather than beside it, which is why the path is unchanged.
      expect(workAfter?.source_version).not.toBe(workBefore?.source_version);
      expect(workAfter?.content_hash).not.toBe(workBefore?.content_hash);
      // ⚠ **And the other conversation was not touched.** Its version compared equal, so it was never
      // fetched — the whole of what a census buys over a full re-export.
      expect(recipesAfter).toEqual(recipesBefore);

      const download = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(WORK_THREAD)}`);
      expect((await download.text())).toContain("one more thing");

      // Put the mailbox back: this fake is shared by every test in the file.
      gmail.purge("m-reply");
    }, 120_000);

    /**
     * ⚠⚠ **Deletion latency is bounded by the floor, and the mechanism is one sentence**: absence from a completed census is the evidence. Nothing
     * narrows a selection and nothing sets `force_full_next_read`: the deletion leaves the Manifest
     * on the first census the fourteenth slot's floor allows, five minutes stood in for by ageing the
     * attempt stamps — `fullEveryMs` having been deleted rather than retuned.
     */
    it("⚠⚠ removes a conversation the person moved to the bin, on the first pulse the floor allows", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      await pulse(fixture);
      const before = await manifestOnceItHas(fixture, 2);

      // Trashing is a label change and nothing else, so the thread simply leaves the listing — no
      // error, no hint. It is also *itself* the mailbox event that moves `historyId`, so the
      // quiescence token cannot suppress the census that notices: the two mechanisms cannot deadlock.
      gmail.trash("m-3");
      try {
        await ageTheLastAttempt(connectionId);
        await pulse(fixture);
        const after = await manifestOnceItHas(fixture, 1, before.manifest_version);

        expect(after.items.map((item) => item.path)).toEqual([WORK_THREAD]);
        // A deletion is a mutation, so the version moved — which is how a Device learns to remove its
        // local copy.
        expect(BigInt(after.manifest_version)).toBeGreaterThan(BigInt(before.manifest_version));
      } finally {
        // A failed assertion must not leave the next scenario's shared mailbox in the bin.
        gmail.relabel("m-3", { remove: ["TRASH"], add: ["INBOX"] });
      }
    }, 120_000);

    it("narrows to a label, through the one gated deletion path", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      await pulse(fixture);
      await manifestOnceItHas(fixture, 2);

      gmail.addLabel({ id: "Label_work", name: "Work" });
      gmail.relabel("m-1", { add: ["Label_work"] });

      // ⚠ **The write deletes nothing.** It sets `force_full_next_read`; the next read censuses the
      // narrowed selection — *unconditionally*, because a `full` read ignores the quiescence token,
      // which is exactly what makes a narrowing safe  — and reconciliation removes what
      // did not come back. There is no second code path by which a user's files leave their disk.
      const narrowed = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, {
        config: { selection: ["Label_work"] },
      });
      expect(narrowed.status).toBe(200);

      const stillThere = (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;
      expect(stillThere.items).toHaveLength(2);

      await pulse(fixture);
      const after = await manifestOnceItHas(fixture, 1);

      // ⚠ The label is on **one message** of `t-work`, and the whole conversation stays: membership is
      // the filtered listing's answer and the digest is the unfiltered walk's, so a thread one of
      // whose messages carries the label renders in full.
      expect(after.items.map((item) => item.path)).toEqual([WORK_THREAD]);

      // Put the mailbox back.
      gmail.relabel("m-1", { remove: ["Label_work"] });
      gmail.removeLabel("Label_work");
    }, 120_000);
  });

  splitDescribe("attachments through the production Runtime, Exporter and durable Manifest", () => {
    const file = (name: string, book = false) => ({ filename: name, mimeType: book ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/pdf", sizeBytes: 3, bytes: Buffer.from("abc") });
    const rows = async (connectionId: string) => (await schema.query<{source_object_id: string; kind: string; path: string; content_hash: string | null; source_version: string | null; unretrievable_code: string | null}>(
      "select source_object_id,kind,path,content_hash,source_version,unretrievable_code from manifest_files where connection_id=$1 order by source_object_id", [connectionId])).rows;
    const edgeCount = async (connectionId: string) => (await schema.query<{ n: string }>("select count(*)::text as n from manifest_file_memberships m join manifest_files p on p.id=m.parent_file_id where p.connection_id=$1", [connectionId])).rows[0]!.n;
    const cursor = async (connectionId: string) => (await schema.query<{ cursor: string | null }>("select cursor from connections where id=$1", [connectionId])).rows[0]!.cursor;
    const directly = async (fixture: TestAccountFixture, connectionId: string, bodyFetchBudgetBytes = 512 * 1024 * 1024) => {
      const refresh = refreshWith(api.app, { ...quickLadder(), bounds: { bodyFetchBudgetBytes, firstPortionMs: 0, portionEveryMs: 0 } });
      return refresh.readConnection(fixture.scope, connectionId, new Date());
    };
    const reset = async (connectionId: string) => {
      await schema.query("update manifest_files set source_version=NULL where connection_id=$1", [connectionId]);
      await schema.query("update connections set cursor=NULL where id=$1", [connectionId]);
    };
    const books = async (name: string): Promise<Converted> => ({ kind: "converted", artifacts: name.endsWith(".xlsx")
      ? ["first", " second\n", ""].map((key, index) => ({ key, title: `Tab ${index}`, ext: "csv", text: "a,b\r\n" + "1,2\r\n".repeat(140) }))
      : [{ key: "", title: "", ext: "md", text: "# Converted document" }] });

    const evict = async (fixture: TestAccountFixture) => {
      await schema.query("update buffer_objects set expires_at=now()-interval '1 day' where vault_id=$1", [fixture.scope.vaultId]);
      expect((await api.app.get(DeliveryBufferService).sweep(new Date())).collected).toBeGreaterThan(0);
      expect((await schema.query<{n: string}>("select count(*)::text as n from buffer_objects where vault_id=$1", [fixture.scope.vaultId])).rows[0]!.n).toBe("0");
    };
    const preparationsSettled = async () => {
      const deadline = performance.now() + 40_000;
      for (;;) {
        const counts = await withPrepareQueue(api.queuePrefix, (queue) => queue.getJobCounts("waiting", "active", "delayed", "prioritized", "failed"));
        expect(counts.failed).toBe(0);
        if (Object.values(counts).every((count) => count === 0)) break;
        if (performance.now() > deadline) throw new Error("Gmail preparations never settled");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };

    const prepare = async (fixture: TestAccountFixture, paths: string[]) => {
      // Held while the request runs: a job it queued for one tab restores its siblings too, and a
      // sibling the request reaches after that answers `available`, not `queued`.
      await withPrepareQueue(api.queuePrefix, (queue) => queue.pause());
      const response = await fixture.client.post("/api/device/prepare", { paths })
        .finally(() => withPrepareQueue(api.queuePrefix, (queue) => queue.resume()));
      expect(response.status).toBe(200);
      expect(((await response.json()) as { results: { path: string; outcome: string }[] }).results).toEqual(paths.map((path) => expect.objectContaining({ path, outcome: "queued" })));
      await preparationsSettled();
    };

    it("excludes only a proved historical workbook inventory and preserves unknown and neighboring sheets", async () => {
      const label = "Label_html_derivatives", message = "html-derivatives-owner", thread = "t-html-derivatives";
      gmail.addLabel({ id: label, name: "HTML derivatives" }); convert = books;
      const files = [file("old.xlsx", true), file("neighbor.xlsx", true)];
      gmail.deliver({ id: message, threadId: thread, labelIds: [label], text: "books", attachments: files });
      const fixture = await enrol(); const connectionId = await connect(fixture, [label]);
      await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      try {
        const before = await rows(connectionId);
        const old = before.filter(row => row.kind === "spreadsheet_tab" && row.path.includes("old"));
        const neighbor = before.filter(row => row.kind === "spreadsheet_tab" && row.path.includes("neighbor"));
        expect(old).toHaveLength(3); expect(neighbor).toHaveLength(3);
        gmail.deliver({ id: message, threadId: thread, labelIds: [label], text: "books", attachments: [{ ...files[0]!, filename: "page.xhtml", mimeType: "application/pdf" }, files[1]!] });
        await schema.query("update manifest_files set source_version='unknown historical inventory' where connection_id=$1 and source_object_id=$2", [connectionId, old[0]!.source_object_id]);
        await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and kind=$2", [connectionId, GMAIL_THREAD_KIND]);
        await schema.query("update connections set cursor=NULL where id=$1", [connectionId]);
        const marker = conversions.length;
        await directly(fixture, connectionId);
        expect((await rows(connectionId)).filter(row => row.kind === "spreadsheet_tab")).toHaveLength(6);
        expect(conversions.length).toBe(marker);
        await schema.query("update manifest_files set source_version=$3 where connection_id=$1 and source_object_id=$2", [connectionId, old[0]!.source_object_id, old[0]!.source_version]);
        await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and kind=$2", [connectionId, GMAIL_THREAD_KIND]);
        await schema.query("update connections set cursor=NULL where id=$1", [connectionId]);
        await directly(fixture, connectionId);
        const after = await rows(connectionId);
        expect(after.filter(row => row.kind === "spreadsheet_tab")).toEqual(neighbor);
        expect(after).toHaveLength(4); expect(await edgeCount(connectionId)).toBe("3");
        expect(conversions.length).toBe(marker);
        await evict(fixture); conversions.length = 0;
        await prepare(fixture, [after.find(row => row.kind === GMAIL_THREAD_KIND)!.path]);
        expect(conversions).toEqual([]);
        expect((await rows(connectionId)).filter(row => row.kind === "spreadsheet_tab")).toEqual(neighbor);
      } finally { await readsSettled(api.queuePrefix); gmail.purge(message); gmail.removeLabel(label); }
    }, 120_000);

    it("refuses an actual HTML HTTP attachment response without excluding the supported original", async () => {
      const label = "Label_html_http", message = "html-http-owner", thread = "t-html-http";
      gmail.addLabel({ id: label, name: "HTML HTTP" }); convert = books;
      const attachment = file("original.pdf");
      gmail.deliver({ id: message, threadId: thread, labelIds: [label], text: "body", attachments: [attachment] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [label]);
      await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      try {
        const before = (await rows(connectionId)).find(row => row.kind === "uploaded_file")!;
        gmail.deliver({ id: message, threadId: thread, labelIds: [label], text: "body", attachments: [{ ...attachment, responseMime: " Text/HTML; charset=utf-8 " }] });
        await reset(connectionId); const calls = conversions.length;
        convert = async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "must not replace previous bytes" }] });
        await directly(fixture, connectionId);
        const after = (await rows(connectionId)).find(row => row.source_object_id === before.source_object_id)!;
        expect(after).toMatchObject({ path: before.path, content_hash: before.content_hash, unretrievable_code: "refused_by_source" });
        expect(await edgeCount(connectionId)).toBe("1"); expect(conversions.length).toBe(calls);
        expect(await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(before.path)}`)).text()).toBe("# Converted document");
        await evict(fixture);
        expect(await (await fixture.client.post("/api/device/prepare", { paths: [before.path] })).json()).toMatchObject({ results: [{ path: before.path, outcome: "unretrievable", unretrievable_reason: "refused_by_source" }] });
      } finally { convert = books; await readsSettled(api.queuePrefix); gmail.purge(message); gmail.removeLabel(label); }
    }, 120_000);

    it("excludes original HTML Content-Type metadata despite conflicting part MIME and legacy JSON name", async () => {
      const label = "Label_html_header", message = "html-header-owner", thread = "t-html-header";
      gmail.addLabel({ id: label, name: "HTML header" }); convert = books;
      const attachment = { ...file("data.json"), attachmentId: "json-old" };
      gmail.deliver({ id: message, threadId: thread, labelIds: [label], text: "body", attachments: [attachment] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [label]);
      await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      try {
        const before = (await rows(connectionId)).find(row => row.kind === "uploaded_file")!;
        expect(before).toBeDefined();
        gmail.deliver({ id: message, threadId: thread, labelIds: [label], text: "body", attachments: [{ ...attachment,
          headers: [{ name: "Content-Disposition", value: "attachment" }, { name: "Content-Type", value: " Text/HTML; charset=utf-8 " }] }] });
        await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and kind=$2", [connectionId, GMAIL_THREAD_KIND]);
        await schema.query("update connections set cursor=NULL where id=$1", [connectionId]);
        const calls = conversions.length, requests = gmail.requests.length;
        await directly(fixture, connectionId);
        const after = await rows(connectionId);
        expect(after.some(row => row.source_object_id === before.source_object_id)).toBe(false);
        expect(after).toHaveLength(1); expect(await edgeCount(connectionId)).toBe("0");
        expect(conversions.length).toBe(calls);
        expect(gmail.requests.slice(requests).some(path => path.includes("/attachments/"))).toBe(false);
        expect(await (await fixture.client.post("/api/device/prepare", { paths: [before.path] })).json()).toMatchObject({ results: [{ path: before.path, outcome: "gone" }] });
        await evict(fixture); const parent = after[0]!;
        await prepare(fixture, [parent.path]);
        const text = await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(parent.path)}`)).text();
        expect(text).toContain("not exported: format excluded"); expect(text).not.toContain(before.path.split("/").at(-1));
        expect(await edgeCount(connectionId)).toBe("0");
      } finally { await readsSettled(api.queuePrefix); gmail.purge(message); gmail.removeLabel(label); }
    }, 120_000);

    it("rejects a stale HTML exclusion when concurrent cold child Prepare changes its row", async () => {
      const label = "Label_html_guard", message = "html-guard-owner", thread = "t-html-guard";
      gmail.addLabel({ id: label, name: "HTML guard" }); convert = books;
      gmail.deliver({ id: message, threadId: thread, labelIds: [label], text: "files", attachments: [file("legacy.pdf"), file("neighbor.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [label]);
      await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
      let entered!: () => void; const converting = new Promise<void>(resolve => { entered = resolve; });
      let reading: Promise<{ error?: unknown }> | undefined;
      try {
        const child = (await rows(connectionId)).find(row => row.kind === "uploaded_file" && row.path.includes("legacy"))!;
        await evict(fixture);
        gmail.deliver({ id: message, threadId: thread, labelIds: [label], text: "files", attachments: [file("page.HTM"), file("waiting.pdf")] });
        await reset(connectionId);
        let first = true;
        convert = async name => { if (name === "waiting.pdf" && first) { first = false; entered(); await held; } return books(name); };
        reading = directly(fixture, connectionId).then(() => ({}), error => ({ error }));
        await Promise.race([converting, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("HTML guard pass never reached neighboring Converter")), 20_000))]);
        await prepare(fixture, [child.path]);
        const repaired = (await rows(connectionId)).find(row => row.source_object_id === child.source_object_id)!;
        expect(repaired).toMatchObject({ path: child.path, content_hash: child.content_hash, unretrievable_code: "refused_by_source" });
        release();
        expect((await reading).error).toEqual(expect.objectContaining({ message: expect.stringContaining("affected rows changed") }));
        expect((await rows(connectionId)).find(row => row.source_object_id === child.source_object_id)).toEqual(repaired);
        expect(await edgeCount(connectionId)).toBe("2"); expect(await cursor(connectionId)).toBeNull();
        await directly(fixture, connectionId);
        expect((await rows(connectionId)).some(row => row.source_object_id === child.source_object_id)).toBe(false);
      } finally { release(); await reading; convert = books; await readsSettled(api.queuePrefix); gmail.purge(message); gmail.removeLabel(label); }
    }, 120_000);

    it("retires observed HTML history after a complete parent read, with cold parent repair and no resurrection", async () => {
      const label = "Label_html_policy", message = "html-policy-owner", thread = "t-html-policy";
      gmail.addLabel({ id: label, name: "HTML policy" });
      const files = [file("legacy.pdf"), { filename: "keep.txt", mimeType: "text/plain", sizeBytes: 4, bytes: Buffer.from("keep") },
        { filename: "data.json", mimeType: "application/json", sizeBytes: 2, bytes: Buffer.from("{}") }];
      gmail.deliver({ id: message, threadId: thread, labelIds: [label], html: "<p>HTML message body</p>", attachments: files });
      gmail.deliver({ id: "html-policy-other", threadId: "t-html-policy-other", labelIds: [label], text: "second parent survives" });
      const fixture = await enrol(); const connectionId = await connect(fixture, [label]);
      await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      try {
        const before = await rows(connectionId);
        const parent = before.find(row => row.source_object_id === thread)!;
        const secondParent = before.find(row => row.source_object_id === "t-html-policy-other")!;
        const child = before.find(row => row.kind === "uploaded_file" && row.path.includes("legacy"))!;
        const keep = before.find(row => row.kind === "uploaded_file" && row.path.includes("keep"))!;
        expect(before).toHaveLength(4); expect(await edgeCount(connectionId)).toBe("2");
        // A retained historical owner is introduced through the same public reconciliation seam.
        const shared = aCompletedPartialEnumeration(connectionId, "incremental", []);
        if (shared.result.outcome !== "completed") throw new Error("fixture result");
        await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope, { ...shared, result: { ...shared.result,
          memberships: [{ parent: { sourceType: GMAIL_UNDER_TEST, sourceObjectId: secondParent.source_object_id, kind: secondParent.kind },
            child: { sourceType: GMAIL_UNDER_TEST, sourceObjectId: child.source_object_id, kind: child.kind } }],
        } });
        expect(await edgeCount(connectionId)).toBe("3");
        const excluded = [{ ...files[0]!, filename: "page.HTML" }, ...files.slice(1)];
        gmail.deliver({ id: message, threadId: thread, labelIds: [label], html: "<p>HTML message body</p>", attachments: excluded });
        await evict(fixture);
        const beforeCursor = await cursor(connectionId);
        await prepare(fixture, [child.path]);
        expect(await cursor(connectionId)).toBe(beforeCursor);
        expect(await edgeCount(connectionId)).toBe("3");
        expect(await (await fixture.client.post("/api/device/prepare", { paths: [child.path] })).json()).toMatchObject({ results: [{ path: child.path, outcome: "unretrievable", unretrievable_reason: "refused_by_source" }] });
        // A transient supported-neighbor failure must not grant gradual HTML deletion.
        await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and source_object_id<>$2", [connectionId, secondParent.source_object_id]);
        await schema.query("update connections set cursor=NULL where id=$1", [connectionId]);
        gmail.failNext({ status: 503, reason: "backendError", whenPathContains: "/attachments/" });
        await directly(fixture, connectionId);
        expect((await rows(connectionId)).some(row => row.source_object_id === child.source_object_id)).toBe(true);
        expect(await edgeCount(connectionId)).toBe("3");
        await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and source_object_id<>$2", [connectionId, secondParent.source_object_id]);
        await schema.query("update connections set cursor=NULL where id=$1", [connectionId]);
        const requests = gmail.requests.length, calls = conversions.length;
        await directly(fixture, connectionId);
        const after = await rows(connectionId);
        expect(after).toHaveLength(3);
        expect(after.some(row => row.source_object_id === child.source_object_id)).toBe(false);
        expect(after.find(row => row.source_object_id === keep.source_object_id)).toMatchObject({ path: keep.path, content_hash: keep.content_hash });
        expect(await edgeCount(connectionId)).toBe("1");
        expect(conversions.length).toBe(calls);
        expect(gmail.requests.slice(requests).some(path => path.includes(`/messages/${message}/attachments/att-${message}-1`))).toBe(false);
        const text = await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(parent.path)}`)).text();
        expect(text).toContain("<p>HTML message body</p>");
        expect(text).toContain("not exported: format excluded"); expect(text).not.toContain(child.path.split("/").at(-1));
        expect(await (await fixture.client.post("/api/device/prepare", { paths: [child.path] })).json()).toMatchObject({ results: [{ path: child.path, outcome: "gone" }] });
        const stableCursor = await cursor(connectionId), stableEdges = await edgeCount(connectionId);
        await evict(fixture); conversions.length = 0; gmail.requests.length = 0;
        await prepare(fixture, [parent.path, secondParent.path]);
        expect(conversions).toEqual([]); expect(gmail.requests.some(path => path.includes("/attachments/"))).toBe(false);
        expect(await cursor(connectionId)).toBe(stableCursor); expect(await edgeCount(connectionId)).toBe(stableEdges);
        expect((await rows(connectionId)).some(row => row.source_object_id === child.source_object_id)).toBe(false);
        const repaired = await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(parent.path)}`)).text();
        expect(repaired).toContain("<p>HTML message body</p>"); expect(repaired).toContain("not exported: format excluded");
        await directly(fixture, connectionId);
        expect((await rows(connectionId)).some(row => row.source_object_id === child.source_object_id)).toBe(false);
      } finally { gmail.beforeRequest = undefined; await readsSettled(api.queuePrefix); gmail.purge(message); gmail.purge("html-policy-other"); gmail.removeLabel(label); }
    }, 120_000);

    it("adopts common formats from a quiet v2 cursor and reuses successful binary children", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_common_adopt", name: "Common adoption" });
      const bytes = Buffer.from("name,value\r\nalpha,1\r\n");
      gmail.deliver({ id: "common-adopt", threadId: "common-adopt", labelIds: ["Label_common_adopt"], text: "files", attachments: [
        file("same.pdf"), file("same.xlsx", true), { filename: "rows.csv", mimeType: "text/csv", sizeBytes: bytes.length, bytes },
      ] });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_common_adopt"]);
      await readsSettled(api.queuePrefix); await pulseAndWait(fixture); await directly(fixture, connectionId);
      const before = await rows(connectionId);
      const csv = before.find((row) => row.kind === "uploaded_file" && row.path.endsWith(".csv"))!;
      expect(csv).toBeDefined();
      await schema.query("delete from manifest_files where connection_id=$1 and source_object_id=$2", [connectionId, csv.source_object_id]);
      await schema.query("update manifest_files set source_version=replace(source_version,'gmail-renderer-v3:','gmail-renderer-v2:') where connection_id=$1 and kind='email_thread'", [connectionId]);
      await schema.query("update connections set cursor=$2 where id=$1", [connectionId, `gmail-renderer-v2:${gmail.historyId}`]);
      const marker = gmail.requests.length; const converted = conversions.length;
      await directly(fixture, connectionId);
      expect(await rows(connectionId)).toEqual(before);
      expect(await edgeCount(connectionId)).toBe("5");
      expect(conversions.slice(converted)).toEqual([]);
      expect(gmail.requests.slice(marker).filter((url) => url.includes("/attachments/"))).toHaveLength(1);
      expect(await cursor(connectionId)).toBe(`gmail-renderer-v3:${gmail.historyId}`);
      const current = gmail.requests.length; await directly(fixture, connectionId);
      expect(gmail.requests.slice(current)).toEqual(["/gmail/v1/users/me/profile"]);
      await evict(fixture); const saved = await rows(connectionId); const edges = await edgeCount(connectionId);
      await prepare(fixture, [csv.path]);
      const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(csv.path)}`);
      expect(response.status).toBe(200); expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
      expect(await rows(connectionId)).toEqual(saved); expect(await edgeCount(connectionId)).toBe(edges);
      gmail.purge("common-adopt"); gmail.removeLabel("Label_common_adopt");
    }, 120_000);

    it("repairs successful renamed text and workbook sheets at saved paths without discovery writes", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_saved_prepare", name: "Saved Prepare" });
      const bytes = Buffer.from("name,value\r\nalpha,1\r\n");
      const files = [file("original.xlsx", true), { filename: "original.csv", mimeType: "text/csv", sizeBytes: bytes.length, bytes }];
      gmail.deliver({ id: "saved-prepare", threadId: "saved-prepare", labelIds: ["Label_saved_prepare"], text: "files", attachments: files });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_saved_prepare"]);
      await readsSettled(api.queuePrefix); await pulseAndWait(fixture); await directly(fixture, connectionId);
      const before = await rows(connectionId); const savedCursor = await cursor(connectionId);
      const edges = (await schema.query("select m.* from manifest_file_memberships m join manifest_files p on p.id=m.parent_file_id where p.connection_id=$1 order by parent_file_id,child_file_id", [connectionId])).rows;
      const targets = before.filter((row) => row.kind !== "email_thread");
      await evict(fixture);
      gmail.deliver({ id: "saved-prepare", threadId: "saved-prepare", labelIds: ["Label_saved_prepare"], text: "files", attachments: files.map((attachment) => ({ ...attachment, filename: attachment.filename.replace("original", "renamed") })) });
      await prepare(fixture, targets.map((row) => row.path));
      expect(await rows(connectionId)).toEqual(before); expect(await cursor(connectionId)).toBe(savedCursor);
      expect((await schema.query("select m.* from manifest_file_memberships m join manifest_files p on p.id=m.parent_file_id where p.connection_id=$1 order by parent_file_id,child_file_id", [connectionId])).rows).toEqual(edges);
      for (const target of targets) {
        const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(target.path)}`);
        expect(response.status).toBe(200);
      }
      gmail.purge("saved-prepare"); gmail.removeLabel("Label_saved_prepare");
    }, 120_000);

    it.each(["decoding", "mime", "charset"])("retains delivered text through %s refusal, cold Prepare and recovery", async (failure) => {
      const label = `Label_common_${failure}`; const message = `common-${failure}`;
      const bytes = Buffer.from("old readable content\r\n");
      const attachment = { filename: "original.txt", mimeType: "text/plain", sizeBytes: bytes.length, bytes };
      gmail.addLabel({ id: label, name: "Common history" });
      gmail.deliver({ id: message, threadId: message, labelIds: [label], text: "files", attachments: [attachment] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [label]);
      await readsSettled(api.queuePrefix); await pulseAndWait(fixture); await directly(fixture, connectionId);
      const before = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      const literal = `gmail/old-mailbox/attachments/${before.path.split("/").at(-1)!}`;
      await schema.query("update manifest_files set path=$3 where connection_id=$1 and source_object_id=$2", [connectionId, before.source_object_id, literal]);
      const ownership = async () => (await schema.query("select m.* from manifest_file_memberships m join manifest_files p on p.id=m.parent_file_id where p.connection_id=$1 order by parent_file_id,child_file_id", [connectionId])).rows;
      const edges = await ownership();
      const refused = { ...attachment, filename: "renamed.txt", ...(failure === "mime" ? { mimeType: "image/png" }
        : failure === "charset" ? { mimeType: "text/plain; charset=not-an-encoding" }
        : { bytes: Buffer.from([0xff]), sizeBytes: 1 }) };
      gmail.deliver({ id: message, threadId: message, labelIds: [label], text: "files", attachments: [refused] });
      await evict(fixture); const saved = await rows(connectionId); const savedCursor = await cursor(connectionId);
      await prepare(fixture, [literal]);
      expect(await rows(connectionId)).toEqual(saved.map((row) => row.kind === "uploaded_file" ? { ...row, unretrievable_code: "refused_by_source" } : row)); expect(await ownership()).toEqual(edges);
      expect(await cursor(connectionId)).toBe(savedCursor);
      expect((await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(literal)}`)).status).toBe(503);
      await reset(connectionId); await directly(fixture, connectionId);
      const during = await rows(connectionId);
      expect(during.find((row) => row.kind === "uploaded_file")).toMatchObject({ path: literal, content_hash: before.content_hash, source_object_id: before.source_object_id, unretrievable_code: "refused_by_source" });
      expect(await ownership()).toEqual(edges);
      const refusedPrepare = await fixture.client.post("/api/device/prepare", { paths: [literal] });
      expect(refusedPrepare.status).toBe(200);
      expect(await refusedPrepare.json()).toMatchObject({ results: [{ path: literal, outcome: "unretrievable" }] });
      expect(await rows(connectionId)).toEqual(during); expect(await ownership()).toEqual(edges);
      gmail.deliver({ id: message, threadId: message, labelIds: [label], text: "files", attachments: [attachment] });
      await reset(connectionId); await directly(fixture, connectionId);
      const recovered = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      expect(recovered).toMatchObject({ path: before.path, content_hash: before.content_hash, source_object_id: before.source_object_id, unretrievable_code: null });
      expect(await ownership()).toEqual(edges);
      const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(recovered.path)}`);
      expect(response.status).toBe(200); expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
      gmail.purge(message); gmail.removeLabel(label);
    }, 120_000);

    it("preserves TXT/MD presentation and suffixes with declared charset through discovery, backfill and cold Prepare", async () => {
      convert = async () => { throw new Error("Text attachments must not use Converter"); };
      const texts = [
        { filename: "plain.txt", mimeType: "text/plain; charset=windows-1251", bytes: Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 13, 10]), expected: Buffer.from("Привет\r\n") },
        { filename: "notes.md", mimeType: "text/markdown", bytes: Buffer.from("\ufeff# Привет\r\n\r\n- пункт\r\n") },
        { filename: "empty.txt", mimeType: "application/octet-stream", bytes: Buffer.alloc(0) },
      ];
      gmail.addLabel({ id: "Label_text", name: "Text" });
      gmail.deliver({ id: "text-files", threadId: "t-text-files", labelIds: ["Label_text"], text: "body",
        attachments: texts.map((file) => ({ ...file, sizeBytes: file.bytes.length })) });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_text"]);
      await readsSettled(api.queuePrefix); await pulseAndWait(fixture); await directly(fixture, connectionId);
      const children = (await rows(connectionId)).filter((row) => row.kind === "uploaded_file");
      expect(children).toHaveLength(texts.length);
      const check = async () => {
        for (const text of texts) {
          const [stem, ext] = text.filename.split(".");
          const row = children.find((child) => child.path.split("/").at(-1)!.startsWith(`${stem}__`))!;
          expect(row.path.endsWith(`.${ext}`)).toBe(true);
          const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(row.path)}`);
          expect(response.status).toBe(200);
          expect(Buffer.from(await response.arrayBuffer())).toEqual(text.expected ?? text.bytes);
        }
      };
      await check();
      // Recreate the old ignored-child state while the thread and mailbox stay settled.
      await schema.query("delete from manifest_files where connection_id=$1 and kind='uploaded_file'", [connectionId]);
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).filter((row) => row.kind === "uploaded_file")).toEqual([]);
      await schema.query("update connections set source_type='gmail' where id=$1", [connectionId]);
      await schema.query("update manifest_files set source_type='gmail' where connection_id=$1", [connectionId]);
      await schema.query(await readFile(new URL("../../drizzle/0037_text_attachment_backfill.sql", import.meta.url), "utf8"));
      await schema.query("update connections set source_type=$2 where id=$1", [connectionId, GMAIL_UNDER_TEST]);
      await schema.query("update manifest_files set source_type=$2 where connection_id=$1", [connectionId, GMAIL_UNDER_TEST]);
      await directly(fixture, connectionId);
      expect(await rows(connectionId)).toEqual(expect.arrayContaining(children));
      expect(await edgeCount(connectionId)).toBe(String(texts.length));
      await check();
      await evict(fixture); await prepare(fixture, children.map((row) => row.path)); await check();
      expect(await rows(connectionId)).toEqual(expect.arrayContaining(children));
      gmail.purge("text-files"); gmail.removeLabel("Label_text");
    }, 120_000);

    it("backfills legacy quiet Content-ID threads under bounds and restores them through cold Prepare", async () => {
      convert = books;
      const attachments = [file("cid.pdf"), file("cid.xlsx", true), {
        ...file("cid.docx"), mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }].map((attachment, index) => ({ ...attachment, headers: [
        { name: "Content-Disposition", value: `attachment; filename="${attachment.filename}"` },
        { name: "Content-ID", value: `<file-${index}>` },
      ] }));
      gmail.addLabel({ id: "Label_cid", name: "CID" });
      gmail.deliver({ id: "cid-owner", threadId: "t-cid", labelIds: ["Label_cid"], text: "files",
        attachments: [...attachments, file("neighbor.pdf")] });
      gmail.deliver({ id: "cid-settled", threadId: "t-cid-settled", labelIds: ["Label_cid"], text: "already current" });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_cid"]);
      await readsSettled(api.queuePrefix); await pulseAndWait(fixture); await directly(fixture, connectionId);
      const first = await rows(connectionId);
      expect(first).toHaveLength(8);
      const neighbor = first.find((row) => row.path.includes("/neighbor__"))!;
      const children = first.filter((row) => row.kind !== "email_thread");
      // Seed the prior renderer's durable facts without any provider mailbox event.
      await schema.query("delete from manifest_files where connection_id=$1 and kind<>'email_thread' and source_object_id<>$2", [connectionId, neighbor.source_object_id]);
      const legacyVersion = createHash("sha256").update("cid-owner").digest("base64url");
      const historyId = gmail.historyId;
      await schema.query("update manifest_files set source_version=$2 where connection_id=$1 and source_object_id='t-cid' and kind='email_thread'", [connectionId, legacyVersion]);
      await schema.query("update connections set cursor=$2 where id=$1", [connectionId, historyId]);
      expect(await rows(connectionId)).toHaveLength(3); expect(await edgeCount(connectionId)).toBe("1");
      const marker = conversions.length; const requestMarker = gmail.requests.length;
      await directly(fixture, connectionId, 1);
      expect(await cursor(connectionId)).toBe(historyId);
      expect((await rows(connectionId)).find((row) => row.source_object_id === "t-cid")?.source_version).toBeNull();
      expect(conversions.slice(marker)).toEqual([]);
      await directly(fixture, connectionId);
      expect(gmail.historyId).toBe(historyId);
      expect(await rows(connectionId)).toEqual(first); expect(await edgeCount(connectionId)).toBe("6");
      expect(await cursor(connectionId)).toBe(`gmail-renderer-v3:${historyId}`);
      expect(conversions.slice(marker)).toEqual(attachments.map((attachment) => attachment.filename));
      expect(gmail.requests.slice(requestMarker).some((path) => path.includes("/threads/t-cid-settled"))).toBe(false);
      const parent = first.find((row) => row.source_object_id === "t-cid")!;
      const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(parent.path)}`);
      expect(response.status).toBe(200);
      const text = await response.text();
      for (const child of children) expect(text).toContain(child.path.split("/").at(-1)!);
      expect(text).not.toContain("not an eligible supported attachment");
      const quietMarker = gmail.requests.length;
      await directly(fixture, connectionId);
      expect(gmail.requests.slice(quietMarker)).toEqual(["/gmail/v1/users/me/profile"]);
      expect(await rows(connectionId)).toEqual(first);
      expect(conversions.slice(marker)).toEqual(attachments.map((attachment) => attachment.filename));
      await evict(fixture); await prepare(fixture, children.map((row) => row.path));
      expect(await rows(connectionId)).toEqual(first);
      for (const child of children) {
        const restored = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(child.path)}`);
        expect(restored.status).toBe(200);
        expect(createHash("sha256").update(Buffer.from(await restored.arrayBuffer())).digest("hex")).toBe(child.content_hash);
      }
      gmail.purge("cid-owner"); gmail.purge("cid-settled"); gmail.removeLabel("Label_cid");
    }, 120_000);

    it("Gmail and Slack share one Vault safely through both resets and independent last-owner retirement", async () => {
      const slack = await startFakeSlack();
      const slackType = "slack_joint_under_test";
      const now = Date.UTC(2026, 7, 1, 12);
      const channel = "CJOINT"; const share = `${Math.floor((now - 86_400_000) / 1000)}.000001`;
      const keys = ["", "\uFEFFjoint", "Ж".repeat(512)];
      convert = async (name) => ({ kind: "converted", artifacts: name.endsWith(".xlsx")
        ? keys.map((key, index) => ({ key, title: `Joint ${index}`, ext: "csv", text: `key,value\r\n${index},same bytes\r\n` }))
        : [{ key: "", title: "", ext: "md", text: "# Same document bytes" }] });
      const real = defineSlackSource(slack.endpoints, () => now, converter);
      const extractor = real.extractor as CensusExtractor<SlackConfig, SlackRaw>;
      api.app.get(SourceRegistry).register({ ...real, sourceType: slackType, instructions: undefined, extractor: { ...extractor,
        fetchObject: async (...args: Parameters<typeof extractor.fetchObject>) => ({ ...(await extractor.fetchObject(...args)), sourceType: slackType }),
        fetchParent: async function* (...args: Parameters<NonNullable<typeof extractor.fetchParent>>) {
          for await (const event of extractor.fetchParent!(...args)) yield event.kind === "entity" ? { ...event, entity: { ...event.entity, sourceType: slackType } } : event;
        },
      } } as SourcePlugin);
      gmail.addLabel({ id: "Label_joint", name: "Joint" });
      gmail.deliver({ id: "joint-files", threadId: "t-joint", internalDate: now - 86_400_000, labelIds: ["Label_joint"], text: "shared files", subject: "Joint", attachments: [file("same.pdf"), file("same.xlsx", true)] });
      gmail.deliver({ id: "joint-text", threadId: "t-joint", internalDate: now, labelIds: ["Label_joint"], text: "surviving text", subject: "Joint" });
      slack.addChannel({ id: channel, name: "joint" });
      slack.post({ channelId: channel, ts: share, text: "shared files", files: ["same.pdf", "same.xlsx"].map((name, index) => slack.addFile({ id: `FJOINT${index}`, name, mimetype: file(name, name.endsWith(".xlsx")).mimeType, mode: "hosted", is_external: false, size: 3 }, Buffer.from("abc"))) });
      let fixture: TestAccountFixture | undefined; const connectionIds: string[] = [];
      try {
        fixture = await enrol(); const account = fixture;
        const gmailId = await connect(account, ["Label_joint"]); connectionIds.push(gmailId);
        const connected = await asBrowser(account, "POST", "/api/dashboard/connections/token", { source_type: slackType, config: { selection: [channel], horizonDays: 30 }, token: "xoxp-joint-fake-user" });
        expect(connected.status).toBe(201);
        const slackId = connectWithTokenResponseSchema.parse(await connected.json()).connection_id; connectionIds.push(slackId);
        await readsSettled(api.queuePrefix); await pulse(account); await readsSettled(api.queuePrefix);
        const refresh = refreshWith(api.app, { ...quickLadder(), bounds: { firstPortionMs: 0, portionEveryMs: 0 } });
        const readBoth = async () => {
          expect(await refresh.readConnection(account.scope, gmailId, new Date())).toEqual({ kind: "read" });
          expect(await refresh.readConnection(account.scope, slackId, new Date())).toEqual({ kind: "read" });
        };
        const snapshot = async (db: Pick<typeof schema.db, "execute"> = schema.db) => ({
          files: (await db.execute<Record<string, unknown>>(sql`select * from manifest_files where vault_id=${account.scope.vaultId} order by id`)).rows,
          connections: (await db.execute<Record<string, unknown>>(sql`select * from connections where vault_id=${account.scope.vaultId} order by id`)).rows,
          edges: (await db.execute<Record<string, unknown>>(sql`select m.* from manifest_file_memberships m join manifest_files p on p.id=m.parent_file_id where p.vault_id=${account.scope.vaultId} order by parent_file_id,child_file_id`)).rows,
          buffers: (await db.execute<Record<string, unknown>>(sql`select * from buffer_objects where vault_id=${account.scope.vaultId} order by content_hash`)).rows,
        });
        const downloaded = async (path: string) => {
          const response = await account.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
          expect(response.status).toBe(200); return Buffer.from(await response.arrayBuffer());
        };
        await readBoth(); await readBoth();
        const gmailBefore = await rows(gmailId); const slackBefore = await rows(slackId);
        expect(gmailBefore).toHaveLength(5); expect(slackBefore).toHaveLength(5);
        expect([...gmailBefore, ...slackBefore].every((row) => row.source_version !== null)).toBe(true);
        const gmailChildren = gmailBefore.filter((row) => row.kind !== "email_thread");
        const slackChildren = slackBefore.filter((row) => ["uploaded_file", "spreadsheet_tab"].includes(row.kind));
        expect(gmailChildren.map((row) => row.content_hash).sort()).toEqual(slackChildren.map((row) => row.content_hash).sort());
        const bytes = new Map<string, Buffer>();
        for (const row of [...gmailBefore, ...slackBefore]) {
          const body = await downloaded(row.path); expect(createHash("sha256").update(body).digest("hex")).toBe(row.content_hash); bytes.set(row.path, body);
        }
        const conversionMark = conversions.length; await readBoth();
        expect(conversions.length).toBe(conversionMark); expect(await rows(gmailId)).toEqual(gmailBefore); expect(await rows(slackId)).toEqual(slackBefore);
        await readsSettled(api.queuePrefix);
        const before = await snapshot();
        const migrations = await Promise.all(["0033_gmail_attachment_renderer_reset.sql", "0034_slack_attachment_renderer_reset.sql"].map((name) => readFile(new URL(`../../drizzle/${name}`, import.meta.url), "utf8")));
        await schema.db.transaction(async (tx) => {
          await tx.execute(sql`update manifest_files set source_type=case when connection_id=${gmailId} then 'gmail' else 'slack' end where connection_id in (${gmailId},${slackId})`);
          await tx.execute(sql`update connections set source_type=case when id=${gmailId} then 'gmail' else 'slack' end where id in (${gmailId},${slackId})`);
          const canonical = { ...before,
            files: before.files.map((row) => ({ ...row, source_type: row.connection_id === gmailId ? "gmail" : "slack" })),
            connections: before.connections.map((row) => ({ ...row, source_type: row.id === gmailId ? "gmail" : "slack" })),
          };
          expect(await snapshot(tx)).toEqual(canonical);
          await tx.execute(sql.raw(migrations[0]!));
          const afterGmail = { ...canonical,
            files: canonical.files.map((row) => row.source_type === "gmail" ? { ...row, source_version: null } : row),
            connections: canonical.connections.map((row) => row.source_type === "gmail" ? { ...row, cursor: null } : row),
          };
          expect(await snapshot(tx)).toEqual(afterGmail);
          await tx.execute(sql.raw(migrations[1]!));
          expect(await snapshot(tx)).toEqual({ ...afterGmail,
            files: afterGmail.files.map((row) => ({ ...row, source_version: null })),
            connections: afterGmail.connections.map((row) => ({ ...row, cursor: null })),
          });
          await tx.execute(sql`update manifest_files set source_type=case when connection_id=${gmailId} then ${GMAIL_UNDER_TEST} else ${slackType} end where connection_id in (${gmailId},${slackId})`);
          await tx.execute(sql`update connections set source_type=case when id=${gmailId} then ${GMAIL_UNDER_TEST} else ${slackType} end where id in (${gmailId},${slackId})`);
        });
        expect(await snapshot()).toEqual({ ...before, files: before.files.map((row) => ({ ...row, source_version: null })), connections: before.connections.map((row) => ({ ...row, cursor: null })) });
        for (const [path, body] of bytes) expect(await downloaded(path)).toEqual(body);
        await readBoth(); await readBoth();
        expect(await rows(gmailId)).toEqual(gmailBefore); expect(await rows(slackId)).toEqual(slackBefore); expect((await snapshot()).edges).toEqual(before.edges);
        for (const [path, body] of bytes) expect(await downloaded(path)).toEqual(body);
        const stableMark = conversions.length; await readBoth(); await readBoth(); expect(conversions.length).toBe(stableMark);
        const slackState = (await snapshot()).files.filter((row) => row.connection_id === slackId);
        const slackEdges = (await snapshot()).edges;
        gmail.purge("joint-files"); expect(await refresh.readConnection(account.scope, gmailId, new Date())).toEqual({ kind: "read" });
        expect((await rows(gmailId)).map((row) => row.kind)).toEqual(["email_thread"]);
        expect((await snapshot()).files.filter((row) => row.connection_id === slackId)).toEqual(slackState);
        expect((await snapshot()).edges).toEqual(slackEdges.filter((edge) => slackState.some((row) => row.id === edge.parent_file_id)));
        for (const row of slackBefore) expect(await downloaded(row.path)).toEqual(bytes.get(row.path));
        const gmailParent = (await snapshot()).files.filter((row) => row.connection_id === gmailId);
        const gmailParentBytes = await downloaded((await rows(gmailId))[0]!.path);
        slack.setMessageFiles(channel, share, []); expect(await refresh.readConnection(account.scope, slackId, new Date())).toEqual({ kind: "read" });
        expect((await rows(slackId)).some((row) => ["uploaded_file", "spreadsheet_tab"].includes(row.kind))).toBe(false);
        expect((await snapshot()).edges).toEqual([]);
        expect((await snapshot()).files.filter((row) => row.connection_id === gmailId)).toEqual(gmailParent);
        expect(await downloaded((await rows(gmailId))[0]!.path)).toEqual(gmailParentBytes);
      } finally {
        await readsSettled(api.queuePrefix);
        if (fixture) for (const connectionId of connectionIds) expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`)).status).toBe(200);
        await readsSettled(api.queuePrefix); await slack.close();
        gmail.purge("joint-files"); gmail.purge("joint-text"); gmail.removeLabel("Label_joint");
      }
    }, 120_000);

    it("cold device Prepare restores parent, document and exact CSV keys after full eviction with fresh handles", async () => {
      const keys = ["", "\uFEFFleading", "Ж".repeat(512)];
      convert = async (name) => ({ kind: "converted", artifacts: name.endsWith(".xlsx")
        ? keys.map((key, index) => ({ key, title: `Selected ${index}`, ext: "csv", text: `key,value\r\n${index},selected\r\n` }))
        : [{ key: "", title: "", ext: "md", text: "# Fresh document" }] });
      gmail.addLabel({ id: "Label_cold", name: "Cold" });
      const files = [file("cold.pdf"), file("cold.xlsx", true)];
      gmail.deliver({ id: "cold-owner", threadId: "t-cold", internalDate: Date.UTC(2026, 7, 1), labelIds: ["Label_cold"], text: "current text", subject: "Cold", attachments: files });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_cold"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      const before = await rows(connectionId); expect(before).toHaveLength(5);
      const beforeEdges = await edgeCount(connectionId); const beforeCursor = await cursor(connectionId);
      await evict(fixture);
      for (const row of before) expect((await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(row.path)}`)).status).toBe(503);
      gmail.deliver({ id: "cold-owner", threadId: "t-cold", internalDate: Date.UTC(2026, 7, 1), labelIds: ["Label_cold"], text: "current text", subject: "Cold", attachments: files.map((item, index) => ({ ...item, attachmentId: `fresh-cold-${index}` })) });
      conversions.length = 0; gmail.requests.length = 0;
      const parent = before.find((row) => row.kind === "email_thread")!;
      await prepare(fixture, [parent.path]);
      expect(conversions).toEqual([]); expect(gmail.requests.some((url) => url.includes("/attachments/"))).toBe(false);
      const parentDownload = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(parent.path)}`);
      expect(parentDownload.status).toBe(200); const parentBytes = Buffer.from(await parentDownload.arrayBuffer());
      expect(createHash("sha256").update(parentBytes).digest("hex")).toBe(parent.content_hash);
      for (const child of before.filter((row) => row.kind !== "email_thread")) expect(parentBytes.toString()).toContain(child.path.split("/").at(-1));
      const children = before.filter((row) => row.kind !== "email_thread");
      await prepare(fixture, children.map((row) => row.path));
      for (const child of children) {
        const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(child.path)}`);
        expect(response.status).toBe(200);
        expect(createHash("sha256").update(Buffer.from(await response.arrayBuffer())).digest("hex")).toBe(child.content_hash);
      }
      expect(gmail.requests.some((url) => url.includes("/attachments/fresh-cold-0"))).toBe(true);
      expect(gmail.requests.some((url) => url.includes("/attachments/fresh-cold-1"))).toBe(true);
      expect(await rows(connectionId)).toEqual(before); expect(await edgeCount(connectionId)).toBe(beforeEdges); expect(await cursor(connectionId)).toBe(beforeCursor);
      gmail.purge("cold-owner"); gmail.removeLabel("Label_cold");
    }, 120_000);

    it("cold refusal and missing part/key/handle preserve delivered identities, paths, hashes and ownership", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_cold_failures", name: "Cold failures" });
      const files = [file("failure.pdf"), file("failure.xlsx", true)];
      gmail.deliver({ id: "cold-failure-owner", threadId: "t-cold-failure", labelIds: ["Label_cold_failures"], text: "files", attachments: files });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_cold_failures"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      const initial = await rows(connectionId); const edges = await edgeCount(connectionId); const initialCursor = await cursor(connectionId);
      const targets = initial.filter((row) => row.kind === "uploaded_file" || (row.kind === "spreadsheet_tab" && row.source_object_id.endsWith("~")));
      expect(targets).toHaveLength(2);
      await evict(fixture); convert = async () => ({ kind: "refused", reason: "encrypted" });
      await prepare(fixture, targets.map((row) => row.path));
      for (const target of targets) expect((await rows(connectionId)).find((row) => row.source_object_id === target.source_object_id)).toEqual({ ...target, unretrievable_code: "refused_by_source" });
      expect(await edgeCount(connectionId)).toBe(edges); expect(await cursor(connectionId)).toBe(initialCursor);
      await reset(connectionId); convert = books; await directly(fixture, connectionId);
      const recovered = await rows(connectionId); expect(recovered.every((row) => row.unretrievable_code === null)).toBe(true);
      const csv = recovered.find((row) => row.kind === "spreadsheet_tab" && row.source_object_id.endsWith("~"))!;
      await evict(fixture);
      convert = async () => ({ kind: "converted", artifacts: [{ key: "different", title: "Different", ext: "csv", text: "other" }] });
      await prepare(fixture, [csv.path]); expect(await rows(connectionId)).toEqual(recovered);
      convert = books;
      gmail.beforeRequest = (path) => { if (path.includes("/attachments/")) gmail.failNext({ status: 404, reason: "notFound", whenPathContains: "/attachments/" }); };
      await prepare(fixture, [csv.path]); gmail.beforeRequest = undefined; expect(await rows(connectionId)).toEqual(recovered);
      gmail.deliver({ id: "cold-failure-owner", threadId: "t-cold-failure", labelIds: ["Label_cold_failures"], text: "files", attachments: [] });
      // The 404 delays this object's next Prepare. Verify the cooldown, then run the missing-part case now.
      const response = await fixture.client.post("/api/device/prepare", { paths: [csv.path] });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ results: [{ path: csv.path, outcome: "queued" }] });
      await withPrepareQueue(api.queuePrefix, async (queue) => {
        const delayed = await queue.getDelayed();
        expect(delayed).toHaveLength(1);
        const retry = delayed[0]!;
        expect(retry.data).toMatchObject({
          kind: "preparation", vaultId: fixture.scope.vaultId,
          unit: { connectionId, sourceType: GMAIL_UNDER_TEST, sourceObjectId: csv.source_object_id, kind: csv.kind },
        });
        expect(retry.delay).toBeGreaterThan(540_000);
        expect(retry.delay).toBeLessThanOrEqual(600_000);
        await retry.promote();
      });
      await preparationsSettled();
      expect(await rows(connectionId)).toEqual(recovered);
      expect(await edgeCount(connectionId)).toBe(edges); expect(await cursor(connectionId)).not.toBeNull();
      expect((await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(csv.path)}`)).status).toBe(503);
      gmail.purge("cold-failure-owner"); gmail.removeLabel("Label_cold_failures");
    }, 120_000);

    it("cold pending parent repair preserves NULL discovery and memberships without converting known books", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_cold_pending", name: "Pending" });
      gmail.deliver({ id: "cold-pending-owner", threadId: "t-cold-pending", labelIds: ["Label_cold_pending"], text: "current text", attachments: [file("pending.xlsx", true)] });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_cold_pending"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      await reset(connectionId); const before = await rows(connectionId); const edges = await edgeCount(connectionId);
      await evict(fixture); conversions.length = 0;
      const parent = before.find((row) => row.kind === "email_thread")!;
      await prepare(fixture, [parent.path]);
      expect(conversions).toEqual([]); expect(await edgeCount(connectionId)).toBe(edges); expect(await cursor(connectionId)).toBeNull();
      expect((await rows(connectionId)).every((row) => row.source_version === null)).toBe(true);
      expect((await rows(connectionId)).filter((row) => row.kind !== "email_thread")).toEqual(before.filter((row) => row.kind !== "email_thread"));
      const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(parent.path)}`);
      expect(response.status).toBe(200); expect(await response.text()).toContain("waiting for attachment discovery");
      await directly(fixture, connectionId); expect(await cursor(connectionId)).toBe(`gmail-renderer-v3:${gmail.historyId}`);
      gmail.purge("cold-pending-owner"); gmail.removeLabel("Label_cold_pending");
    }, 120_000);

    it("cold queued Prepare skips a row retired before the worker starts", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_cold_retired", name: "Retired" });
      gmail.deliver({ id: "cold-retired-owner", threadId: "t-cold-retired", labelIds: ["Label_cold_retired"], text: "retired", attachments: [file("retired.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_cold_retired"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      const child = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      await evict(fixture);
      await withPrepareQueue(api.queuePrefix, (queue) => queue.pause());
      try {
        const response = await fixture.client.post("/api/device/prepare", { paths: [child.path] });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ results: [{ path: child.path, outcome: "queued" }] });
        gmail.purge("cold-retired-owner"); await directly(fixture, connectionId); expect(await rows(connectionId)).toEqual([]);
        gmail.requests.length = 0; conversions.length = 0;
      } finally { await withPrepareQueue(api.queuePrefix, (queue) => queue.resume()); }
      await preparationsSettled();
      expect(gmail.requests).toEqual([]); expect(conversions).toEqual([]);
      expect(await rows(connectionId)).toEqual([]); expect(await edgeCount(connectionId)).toBe("0");
      expect((await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(child.path)}`)).status).toBe(404);
      gmail.removeLabel("Label_cold_retired");
    }, 120_000);

    it.each(["retirement", "newer render"])("cold queued Prepare cannot overwrite %s during conversion", async (race) => {
      convert = books;
      gmail.addLabel({ id: "Label_cold_race", name: "Cold race" });
      gmail.deliver({ id: "cold-race-owner", threadId: "t-cold-race", labelIds: ["Label_cold_race"], text: "race", attachments: [file("race.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_cold_race"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      const child = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      await evict(fixture);
      let entered!: () => void; const converting = new Promise<void>((resolve) => { entered = resolve; });
      let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
      let first = true;
      convert = async () => {
        if (first) { first = false; entered(); await held; return books("race.pdf"); }
        return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "# New ordinary render" }] };
      };
      const preparing = prepare(fixture, [child.path]);
      try {
        await Promise.race([converting, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Cold Prepare did not reach Converter")), 20_000))]);
        if (race === "retirement") gmail.purge("cold-race-owner");
        else await reset(connectionId);
        await directly(fixture, connectionId);
        const current = await rows(connectionId); const edges = await edgeCount(connectionId); const currentCursor = await cursor(connectionId);
        if (race === "retirement") expect(current).toEqual([]);
        else expect(current.find((row) => row.kind === "uploaded_file")!.content_hash).not.toBe(child.content_hash);
        release(); await preparing;
        expect(await rows(connectionId)).toEqual(current); expect(await edgeCount(connectionId)).toBe(edges); expect(await cursor(connectionId)).toBe(currentCursor);
        const download = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(child.path)}`);
        expect(download.status).toBe(race === "retirement" ? 404 : 200);
        if (race !== "retirement") expect(await download.text()).toBe("# New ordinary render");
      } finally { release(); await preparing; }
      gmail.purge("cold-race-owner"); gmail.removeLabel("Label_cold_race");
    }, 120_000);

    it.each(["unsupported_content"] as const)("settles a %s document refusal without losing delivered bytes, then recovers after reset", async (reason) => {
      convert = books;
      gmail.addLabel({ id: "Label_doc", name: "Doc" });
      gmail.deliver({ id: "doc-owner", threadId: "t-doc", labelIds: ["Label_doc"], text: "doc", attachments: [file("encrypted.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_doc"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      const before = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!; await reset(connectionId);
      convert = async () => ({ kind: "refused", reason }); await directly(fixture, connectionId);
      expect((await rows(connectionId)).find((row) => row.kind === "uploaded_file")).toMatchObject({ path: before.path, content_hash: before.content_hash, unretrievable_code: "refused_by_source" });
      expect(await cursor(connectionId)).toBe(`gmail-renderer-v3:${gmail.historyId}`); expect((await rows(connectionId)).every((row) => row.source_version !== null)).toBe(true);
      if (reason === "unsupported_content") {
        await schema.query("update connections set source_type='gmail' where id=$1", [connectionId]);
        await schema.query("update manifest_files set source_type='gmail' where connection_id=$1", [connectionId]);
        await schema.query(await readFile(new URL("../../drizzle/0036_converter_content_type_reset.sql", import.meta.url), "utf8"));
        expect(await cursor(connectionId)).toBeNull();
        expect((await rows(connectionId)).every((row) => row.source_version === null)).toBe(true);
        await schema.query("update connections set source_type=$2 where id=$1", [connectionId, GMAIL_UNDER_TEST]);
        await schema.query("update manifest_files set source_type=$2 where connection_id=$1", [connectionId, GMAIL_UNDER_TEST]);
      } else await reset(connectionId);
      convert = books; await directly(fixture, connectionId);
      expect((await rows(connectionId)).find((row) => row.kind === "uploaded_file")).toMatchObject({ path: before.path, content_hash: before.content_hash, unretrievable_code: null });
      expect(await edgeCount(connectionId)).toBe("1");
      gmail.purge("doc-owner"); gmail.removeLabel("Label_doc");
    }, 120_000);

    it.each(["converter"])("ordinary %s refusal retains the delivered literal path after a NULL reset", async (refusal) => {
      convert = books;
      const label = `Label_literal_${refusal}`; const message = `literal-${refusal}`;
      gmail.addLabel({ id: label, name: "Literal" });
      gmail.deliver({ id: message, threadId: `t-${message}`, labelIds: [label], text: "retained file", attachments: [file("previous.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [label]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      const delivered = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      const literalPath = `gmail/previous-mailbox/attachments/${delivered.path.split("/").at(-1)!}`;
      await schema.query("update manifest_files set path=$3 where connection_id=$1 and source_object_id=$2 and kind='uploaded_file'", [connectionId, delivered.source_object_id, literalPath]);
      const previous = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      const download = async (fixture: TestAccountFixture, path: string) => {
        const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
        expect(response.status).toBe(200); return Buffer.from(await response.arrayBuffer());
      };
      const ownership = async () => (await schema.query("select m.* from manifest_file_memberships m join manifest_files p on p.id=m.parent_file_id where p.connection_id=$1 order by parent_file_id,child_file_id", [connectionId])).rows;
      const bytes = await download(fixture, literalPath); const edges = await ownership();
      await reset(connectionId);
      if (refusal === "converter") convert = async () => ({ kind: "refused", reason: "encrypted" });
      else gmail.deliver({ id: message, threadId: `t-${message}`, labelIds: [label], text: "retained file", attachments: [{ ...file("previous.pdf"), sizeBytes: 32 * 1024 * 1024 + 1 }] });
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).find((row) => row.kind === "uploaded_file")).toMatchObject({
        source_object_id: previous.source_object_id, kind: previous.kind, path: literalPath, content_hash: previous.content_hash,
        unretrievable_code: refusal === "converter" ? "refused_by_source" : "too_large",
      });
      expect(await download(fixture, literalPath)).toEqual(bytes); expect(await ownership()).toEqual(edges);
      gmail.purge(message); gmail.removeLabel(label);
    }, 120_000);

    it("refuses ready settlement when a child portion is skipped by an unrelated Source path conflict", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_collision", name: "Collision" });
      gmail.deliver({ id: "collision-owner", threadId: "t-collision", labelIds: ["Label_collision"], text: "file", attachments: [file("collision.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_collision"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      const child = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      await schema.query("update manifest_files set path='gmail/temporary.md' where connection_id=$1 and source_object_id=$2", [connectionId, child.source_object_id]);
      const otherId = await aConnection(schema, fixture.scope);
      const reconciliation = api.app.get(ReconciliationService);
      await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(otherId, [anObject({ sourceObjectId: "path-holder", path: child.path })]));
      await reset(connectionId);
      await expect(directly(fixture, connectionId)).rejects.toThrow();
      expect(await cursor(connectionId)).toBeNull(); expect((await rows(connectionId)).find((row) => row.kind === "email_thread")?.source_version).toBeNull();
      expect((await rows(connectionId)).find((row) => row.kind === "uploaded_file")).toMatchObject({ path: "gmail/temporary.md", content_hash: child.content_hash });
      expect(await edgeCount(connectionId)).toBe("1"); expect((await rows(otherId))[0]?.path).toBe(child.path);
      await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(otherId, []));
      await directly(fixture, connectionId); expect(await cursor(connectionId)).toBe(`gmail-renderer-v3:${gmail.historyId}`);
      expect((await rows(connectionId)).find((row) => row.kind === "uploaded_file")?.path).toBe(child.path);
      gmail.purge("collision-owner"); gmail.removeLabel("Label_collision");
    }, 120_000);

    it("applies the actual Gmail-only reset to a seeded mixed corpus and backfills a quiet mailbox", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_migration", name: "Migration" });
      gmail.deliver({ id: "migration-owner", threadId: "t-migration", labelIds: ["Label_migration"], text: "file", attachments: [file("old.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_migration"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      const unrelated = await enrol(); const otherId = await connect(unrelated, ["Label_migration"]); await readsSettled(api.queuePrefix); await pulseAndWait(unrelated);
      await schema.query("update connections set source_type='gmail',force_full_next_read=true where id=$1", [connectionId]);
      await schema.query("update manifest_files set source_type='gmail' where connection_id=$1", [connectionId]);
      await schema.query("update connections set force_full_next_read=true where id=$1", [otherId]);
      const all = async (table: string) => (await schema.query<Record<string, unknown>>(`select * from ${table} order by id`)).rows;
      const before = await all("manifest_files"); const connections = await all("connections");
      const edges = (await schema.query("select * from manifest_file_memberships order by parent_file_id,child_file_id")).rows;
      const buffer = await all("buffer_objects");
      const child = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      const bytes = await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(child.path)}`)).text();
      const sql = await readFile(new URL("../../drizzle/0033_gmail_attachment_renderer_reset.sql", import.meta.url), "utf8");
      await schema.query(sql);
      expect(await all("manifest_files")).toEqual(before.map((row) => row.source_type === "gmail" ? { ...row, source_version: null } : row));
      expect(await all("connections")).toEqual(connections.map((row) => row.source_type === "gmail" ? { ...row, cursor: null } : row));
      expect((await schema.query("select * from manifest_file_memberships order by parent_file_id,child_file_id")).rows).toEqual(edges);
      expect(await all("buffer_objects")).toEqual(buffer);
      expect(await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(child.path)}`)).text()).toBe(bytes);
      // Restore only the test registry alias; the NULL renderer/cursor state remains the migration's result.
      await schema.query("update connections set source_type=$2,force_full_next_read=false where id=$1", [connectionId, GMAIL_UNDER_TEST]);
      await schema.query("update manifest_files set source_type=$2 where connection_id=$1", [connectionId, GMAIL_UNDER_TEST]);
      const marker = conversions.length; const profile = gmail.historyId;
      await directly(fixture, connectionId);
      expect(gmail.historyId).toBe(profile); expect(conversions.slice(marker)).toEqual(["old.pdf"]);
      expect(await cursor(connectionId)).toBe(`gmail-renderer-v3:${profile}`); expect(await edgeCount(connectionId)).toBe("1");
      expect((await rows(connectionId)).every((row) => row.source_version !== null)).toBe(true);
      expect(await rows(otherId)).toEqual(before.filter((row) => row.connection_id === otherId).map((row) => ({ source_object_id: row.source_object_id, kind: row.kind, path: row.path, content_hash: row.content_hash, source_version: row.source_version, unretrievable_code: row.unretrievable_code })).sort((a, b) => String(a.source_object_id).localeCompare(String(b.source_object_id))));
      gmail.purge("migration-owner"); gmail.removeLabel("Label_migration");
    }, 120_000);

    it.each(["bytes", "500"])("keeps known document %s retries pending while independently deleting an absent conversation", async (failure) => {
      convert = books;
      gmail.addLabel({ id: "Label_retry", name: "Retry" });
      gmail.deliver({ id: "retry-owner", threadId: "t-retry", labelIds: ["Label_retry"], text: "file", attachments: [file("retry.pdf"), file("neighbor.pdf")] });
      gmail.deliver({ id: "retry-orphan", threadId: "t-orphan", labelIds: ["Label_retry"], text: "gone", attachments: [file("orphan.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_retry"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      const before = await rows(connectionId); await reset(connectionId); gmail.purge("retry-orphan");
      if (failure === "bytes" || failure === "size") gmail.deliver({ id: "retry-owner", threadId: "t-retry", labelIds: ["Label_retry"], text: "file", attachments: [
        { ...file("retry.pdf"), ...(failure === "size" ? { body: { size: -1, attachmentId: "retry-handle" } } : { response: { size: 3, data: "YQ" } }) }, file("neighbor.pdf"),
      ] });
      else gmail.beforeRequest = (path) => { if (path.includes("/attachments/att-retry-owner-1")) gmail.failNext({ status: Number(failure), reason: failure === "404" ? "notFound" : "backendError", whenPathContains: "/attachments/" }); };
      await directly(fixture, connectionId); gmail.beforeRequest = undefined;
      const after = await rows(connectionId);
      expect(after).toHaveLength(3); expect(after.find((row) => row.kind === "email_thread")?.source_version).toBeNull(); expect(await cursor(connectionId)).toBeNull();
      for (const old of before.filter((row) => row.source_object_id.startsWith("ga~") && !row.source_object_id.includes(Buffer.from("retry-orphan").toString("base64url")))) expect(after.find((row) => row.source_object_id === old.source_object_id)?.content_hash).toBe(old.content_hash);
      expect(await edgeCount(connectionId)).toBe("2");
      gmail.deliver({ id: "retry-owner", threadId: "t-retry", labelIds: ["Label_retry"], text: "file", attachments: [file("retry.pdf"), file("neighbor.pdf")] });
      await directly(fixture, connectionId); expect(await cursor(connectionId)).toBe(`gmail-renderer-v3:${gmail.historyId}`);
      gmail.purge("retry-owner"); gmail.removeLabel("Label_retry");
    }, 120_000);

    it("keeps a census/body message-set race and deleted selected label from granting deletion", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_race", name: "Race" });
      gmail.deliver({ id: "race-owner", threadId: "t-race", labelIds: ["Label_race"], text: "file", attachments: [file("race.pdf")] });
      gmail.deliver({ id: "race-orphan", threadId: "t-race-orphan", labelIds: ["Label_race"], text: "orphan" });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_race"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      await reset(connectionId); gmail.purge("race-orphan");
      gmail.beforeRequest = (path) => { if (path.includes("/threads/t-race")) { gmail.beforeRequest = undefined; gmail.deliver({ id: "race-reply", threadId: "t-race", labelIds: [], text: "racing reply" }); } };
      await directly(fixture, connectionId);
      expect(await rows(connectionId)).toHaveLength(3); expect(await cursor(connectionId)).toBeNull();
      await directly(fixture, connectionId); expect(await rows(connectionId)).toHaveLength(2); expect(await cursor(connectionId)).toBe(`gmail-renderer-v3:${gmail.historyId}`);
      const before = await rows(connectionId); gmail.removeLabel("Label_race");
      await directly(fixture, connectionId); expect(await rows(connectionId)).toEqual(before);
      gmail.purge("race-owner"); gmail.purge("race-reply");
    }, 120_000);

    it("discovers an oversized parent with omitted data, handle and narrow inline siblings, and preserves bytes on projected failure", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_large", name: "Large" });
      gmail.deliver({ id: "large-owner", threadId: "t-large", labelIds: ["Label_large"], text: "large", subject: "Large", attachments: [file("handle.pdf"), { ...file("inline.pdf"), body: { size: 3, data: "YWJj" } }] });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_large"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      const before = await rows(connectionId);
      const parent = before.find((row) => row.kind === "email_thread")!;
      const edgesBefore = await edgeCount(connectionId); const cursorBefore = await cursor(connectionId);
      await evict(fixture); gmail.oversizeThread("t-large");
      await prepare(fixture, [parent.path]);
      expect((await rows(connectionId)).find((row) => row.kind === "email_thread")).toEqual({ ...parent, unretrievable_code: "too_large" });
      expect((await rows(connectionId)).filter((row) => row.kind !== "email_thread")).toEqual(before.filter((row) => row.kind !== "email_thread"));
      expect(await edgeCount(connectionId)).toBe(edgesBefore); expect(await cursor(connectionId)).toBe(cursorBefore);
      await reset(connectionId);
      const marker = conversions.length; const request = gmail.requests.length;
      await directly(fixture, connectionId);
      expect(conversions.slice(marker)).toEqual(["handle.pdf", "inline.pdf"]);
      const requests = gmail.requests.slice(request);
      expect(requests.some((path) => path.includes("format=metadata"))).toBe(true);
      expect(requests.some((path) => path.includes("/threads/t-large") && path.includes("fields="))).toBe(true);
      expect(requests.some((path) => path.includes("/messages/large-owner") && path.includes("fields="))).toBe(true);
      expect(await cursor(connectionId)).toBe(`gmail-renderer-v3:${gmail.historyId}`);
      expect((await rows(connectionId)).find((row) => row.kind === "email_thread")?.content_hash).toBe(before.find((row) => row.kind === "email_thread")?.content_hash);
      await reset(connectionId);
      gmail.beforeRequest = (path) => { if (path.includes("/threads/t-large") && path.includes("fields=")) gmail.failNext({ status: 500, reason: "backendError", whenPathContains: "/threads/t-large" }); };
      await directly(fixture, connectionId); gmail.beforeRequest = undefined;
      expect(await rows(connectionId)).toHaveLength(3); expect(await edgeCount(connectionId)).toBe("2"); expect(await cursor(connectionId)).toBeNull();
      for (const old of before) expect((await rows(connectionId)).find((row) => row.source_object_id === old.source_object_id)?.content_hash).toBe(old.content_hash);
      gmail.purge("large-owner"); gmail.removeLabel("Label_large");
    }, 120_000);

    it.each(["path", "NULL"])("does not reuse a book with unusable %s facts", async (broken) => {
      convert = books;
      gmail.addLabel({ id: "Label_path", name: "Path" });
      gmail.deliver({ id: "path-owner", threadId: "t-path", labelIds: ["Label_path"], text: "book", attachments: [file("path.xlsx", true)] });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_path"]); await readsSettled(api.queuePrefix); await pulseAndWait(fixture);
      const before = await rows(connectionId); const marker = conversions.length;
      const sheet = before.find((row) => row.kind === "spreadsheet_tab")!;
      const sql = broken === "path" ? "update manifest_files set path='wrong/unusable.csv'" : broken === "digest" ? "update manifest_files set source_version='gmail-files-v1:wrong'" : broken === "NULL" ? "update manifest_files set source_version=NULL" : broken === "refusal" ? "update manifest_files set unretrievable_code='refused_by_source',unretrievable_reason='prior refusal'" : "delete from manifest_files";
      await schema.query(`${sql} where connection_id=$1 and source_object_id=$2`, [connectionId, sheet.source_object_id]);
      await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and kind='email_thread'", [connectionId]);
      await schema.query("update connections set cursor=NULL where id=$1", [connectionId]);
      await directly(fixture, connectionId);
      expect(conversions.slice(marker)).toEqual(["path.xlsx"]);
      expect((await rows(connectionId)).map((row) => row.path)).toEqual(before.map((row) => row.path));
      gmail.purge("path-owner"); gmail.removeLabel("Label_path");
    }, 120_000);

    it("retains exact children across two unchanged reads, reply/read flag/trash/untrash/delete, selected-thread replies and narrowing", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_files", name: "Files" });
      gmail.deliver({ id: "files-owner", threadId: "t-files", labelIds: ["Label_files"], text: "owner", subject: "Files", attachments: [file("plan.pdf"), { ...file("plan.pdf"), mimeType: "image/png" }, { ...file("plan.pdf"), mimeType: "image/png" }] });
      gmail.deliver({ id: "files-reply", threadId: "t-files", labelIds: [], text: "reply", attachments: [file("book.xlsx", true)] });
      const fixture = await enrol();
      const connectionId = await connect(fixture, ["Label_files"]);
      await readsSettled(api.queuePrefix);
      await pulseAndWait(fixture);
      await directly(fixture, connectionId);
      const first = await rows(connectionId);
      expect(first).toHaveLength(5);
      expect(await edgeCount(connectionId)).toBe("4");
      expect(first.every((row) => row.source_version !== null)).toBe(true);
      const parent = first.find((row) => row.kind === "email_thread")!;
      const text = await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(parent.path)}`)).text();
      for (const child of first.filter((row) => row.kind !== "email_thread")) expect(text).toContain(child.path.split("/").at(-1)!);
      expect(text.match(/not an eligible supported attachment/g)).toHaveLength(2);
      expect(conversions.filter((name) => name === "plan.pdf")).toHaveLength(1);
      const marker = conversions.length;
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      expect(await rows(connectionId)).toEqual(first); expect(conversions.length).toBe(marker);
      gmail.relabel("files-reply", { add: ["UNREAD"] });
      await directly(fixture, connectionId);
      expect(await rows(connectionId)).toEqual(first); expect(conversions.length).toBe(marker);
      gmail.deliver({ id: "files-new", threadId: "t-files", labelIds: [], text: "new", attachments: [file("extra.pdf")] });
      await directly(fixture, connectionId);
      expect(await rows(connectionId)).toHaveLength(6); expect(conversions.slice(marker)).toEqual(["extra.pdf"]);
      gmail.trash("files-reply"); await directly(fixture, connectionId);
      expect((await rows(connectionId)).filter((row) => row.kind === "spreadsheet_tab")).toEqual([]);
      expect((await rows(connectionId)).filter((row) => row.kind === "uploaded_file")).toHaveLength(2);
      gmail.relabel("files-reply", { remove: ["TRASH"] }); await directly(fixture, connectionId);
      expect((await rows(connectionId)).filter((row) => row.kind === "spreadsheet_tab").map((row) => row.path)).toEqual(first.filter((row) => row.kind === "spreadsheet_tab").map((row) => row.path));
      gmail.purge("files-new"); await directly(fixture, connectionId); expect(await rows(connectionId)).toHaveLength(5);
      gmail.relabel("files-owner", { remove: ["Label_files"] }); await directly(fixture, connectionId);
      expect(await rows(connectionId)).toEqual([]); expect(await edgeCount(connectionId)).toBe("0");
      gmail.purge("files-owner"); gmail.purge("files-reply"); gmail.removeLabel("Label_files");
    }, 120_000);

    it("reaches the tail of several books under actual bounded reads without reconverting completed groups", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_big", name: "Big" });
      gmail.deliver({ id: "big-owner", threadId: "t-big", labelIds: ["Label_big"], text: "big", subject: "Big", attachments: [file("one.xlsx", true), file("two.xlsx", true), file("three.xlsx", true)] });
      const fixture = await enrol();
      const connectionId = await connect(fixture, ["Label_big"]);
      await readsSettled(api.queuePrefix);
      await pulseAndWait(fixture);
      await directly(fixture, connectionId); await reset(connectionId);
      const marker = conversions.length;
      const counts: number[] = [];
      for (let read = 0; read < 12 && await cursor(connectionId) === null; read++) {
        await directly(fixture, connectionId, 1900);
        counts.push((await rows(connectionId)).filter((row) => row.source_version !== null).length);
      }
      expect(counts.length).toBeGreaterThan(1);
      expect(await cursor(connectionId)).toBe(`gmail-renderer-v3:${gmail.historyId}`);
      expect((await rows(connectionId)).every((row) => row.source_version !== null)).toBe(true);
      expect(await edgeCount(connectionId)).toBe("9");
      expect(conversions.slice(marker).filter((name) => name === "one.xlsx").length).toBeLessThan(counts.length);
      process.stdout.write(`Gmail05 bounded backfill ${JSON.stringify({ budgetBytes: 1900, confirmedRows: counts, conversions: conversions.slice(marker) })}\n`);
      gmail.purge("big-owner"); gmail.removeLabel("Label_big");
    }, 120_000);

    it("keeps prior book bytes and ownership during NULL reset/refusal then retires them only after proven complete zero", async () => {
      convert = books;
      gmail.addLabel({ id: "Label_refusal", name: "Refusal" });
      gmail.deliver({ id: "refusal-owner", threadId: "t-refusal", labelIds: ["Label_refusal"], text: "file", attachments: [file("refusal.xlsx", true), file("neighbor.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, ["Label_refusal"]); await readsSettled(api.queuePrefix);
      await pulseAndWait(fixture);
      await directly(fixture, connectionId); const before = await rows(connectionId); await reset(connectionId);
      convert = async (name) => name.endsWith(".xlsx") ? { kind: "refused", reason: "encrypted" } : books(name);
      await directly(fixture, connectionId);
      const during = await rows(connectionId);
      expect(during.find((row) => row.kind === "email_thread")?.source_version).toBeNull(); expect(await cursor(connectionId)).toBeNull();
      for (const old of before.filter((row) => row.kind === "spreadsheet_tab")) expect(during.find((row) => row.source_object_id === old.source_object_id)?.content_hash).toBe(old.content_hash);
      expect(await edgeCount(connectionId)).toBe("5");
      convert = books; await directly(fixture, connectionId); expect(await rows(connectionId)).toHaveLength(5); expect(await edgeCount(connectionId)).toBe("4");
      gmail.deliver({ id: "refusal-owner", threadId: "t-refusal", labelIds: ["Label_refusal"], text: "empty" }); await reset(connectionId); await directly(fixture, connectionId);
      expect(await rows(connectionId)).toHaveLength(1); expect(await edgeCount(connectionId)).toBe("0");
      gmail.purge("refusal-owner"); gmail.removeLabel("Label_refusal");
    }, 120_000);
  });

  // ── The declarations, on the live registry ───────────────────────────────────────────────────

  describe("what a production boot holds", () => {
    it("⚠⚠ permits a second Gmail Connection over a second Google account", async () => {
      const fixture = await enrol();
      await connect(fixture, []);

      const second = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
        source_type: GMAIL_UNDER_TEST,
        config: { selection: [] },
      });

      expect(second.status).toBe(201);
      const catalog = catalogResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/catalog")).json());
      const entry = catalog.sources.find((one) => one.source_type === GMAIL_SOURCE_TYPE);
      expect(entry?.available).toBe(true);
      expect(entry?.unavailable_reason).toBeNull();
      await readsSettled(api.queuePrefix);
    }, 60_000);

    it("browses the mailbox's labels over the Dashboard API", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      const response = await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/browse`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { nodes: { id: string; name: string; kind: string; has_children: boolean }[] };

      // The route is generic — it resolves the plugin, refuses when `selection` is `null`, and knows
      // nothing about Gmail. What it hands back is the plugin's own flat picker.
      expect(body.nodes.every((node) => node.kind === "root" && node.has_children === false)).toBe(true);
      expect(body.nodes.map((node) => node.id)).toContain("INBOX");
      // ⚠ **A selection names which mail, not its state**, and the three outside the
      // corpus are not offered either — offering them would offer to widen past the law.
      for (const refused of ["SPAM", "TRASH", "DRAFT", "UNREAD", "STARRED", "IMPORTANT"]) {
        expect(body.nodes.map((node) => node.id), refused).not.toContain(refused);
      }
      await readsSettled(api.queuePrefix);
    }, 60_000);
  });
});
