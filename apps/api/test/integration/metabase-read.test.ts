import { type IncomingMessage, type Server, createServer } from "node:http";
import { connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { quickLadder, refreshWith } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **One Metabase read through the Source Runtime**  — connected through the HTTP surface, read by a pulse, against a fake Metabase over the real
 * transport. The fake answers a random loopback port, reached through `OUTBOUND_GUARD_ALLOW`.
 *
 * The fake hands out at most two items per page whatever `limit` asks, so a read that stops at the
 * first page instead of paging to `total` loses files; and it lists a dashboard-only question only
 * when `show_dashboard_questions=true` is asked, as Metabase does.
 *
 * Its corpus is per test: collections and items are replaced, renamed, moved, archived or removed
 * between reads, and it lists an archived item only when `archived=true` is asked, as Metabase does. Every card keeps one `updated_at`, so a changed CSV is a
 * changed result of an unchanged card.
 *
 * Each CSV failure is observed as its outcome. A timeout is not
 * here: the CSV request's own 120 s deadline overrides any the transport is booted with, so it is held
 * by the classifier table (`metabase-classifier.test.ts`) instead of a two-minute wait.
 */

interface FakeItem {
  readonly id: number;
  readonly name: string;
  readonly model: "card" | "dashboard";
  readonly collection_id: number | null;
  readonly dashboard_id?: number;
  readonly archived?: boolean;
}

interface FakeCollection {
  readonly id: number;
  readonly name: string;
  readonly location: string;
  readonly parent_id: number | null;
}

const COLLECTIONS: readonly FakeCollection[] = [{ id: 2, name: "Finance", location: "/", parent_id: null }];

const ITEMS: readonly FakeItem[] = [
  { id: 1, name: "Top level", model: "card", collection_id: null },
  { id: 7, name: "Revenue", model: "card", collection_id: 2 },
  { id: 8, name: "Sales", model: "dashboard", collection_id: 2 },
  { id: 9, name: "Revenue by region", model: "card", collection_id: 2, dashboard_id: 8 },
  { id: 10, name: "Filtered", model: "card", collection_id: 2 },
];

const CARD_EXTRA: Record<number, Record<string, unknown>> = {
  10: {
    parameters: [{ id: "p1", name: "Region", slug: "region", type: "category", required: true }],
    dataset_query: {
      type: "native",
      native: {
        query: "select * from sales where region = {{region}}",
        "template-tags": { region: { id: "p1", name: "region", "display-name": "Region", type: "text", required: true } },
      },
    },
  },
  // Metabase v0.63's shape, copied from a real card: no card `parameters`, the tags a list in a pMBQL stage.
  11: {
    parameters: [],
    dataset_query: {
      "lib/type": "mbql/query",
      database: 2,
      stages: [
        {
          "lib/type": "mbql.stage/native",
          native: "select * from orders where region = {{region}}",
          "template-tags": [{ type: "text", id: "t1", name: "region", "display-name": "Region", required: true }],
        },
      ],
    },
  },
};

const PAGE = 2;

/** How the fake answers one card's CSV export: a status, a drop after the 200, a body over the cap, a 200 that is not CSV, or these rows. */
type CsvAnswer = number | "drop" | "too large" | "not csv" | `${string}\n`;

/** One byte past the transport's 32 MiB response cap. */
const OVER_THE_CAP = 32 * 1024 * 1024 + 1;

interface FakeMetabase {
  readonly origin: string;
  readonly requests: { readonly method: string; readonly path: string; readonly query: URLSearchParams }[];
  readonly csvAnswers: Map<number, CsvAnswer>;
  /** Cards and dashboards whose `/api/card/:id` or `/api/dashboard/:id` answers 200 with a body that is not JSON. */
  readonly malformed: Set<number>;
  /** The instance as it is now; a test edits it between reads. */
  collections: FakeCollection[];
  items: FakeItem[];
  /** `"<collection>@<offset>"` of an items page that answers 500, as a listing failing mid-walk does. */
  readonly failingPages: Set<string>;
  /** Collections (`"root"` or an id) whose listing answers `total: null`, as Metabase v0.63 does for an empty root. */
  readonly nullTotals: Set<string>;
  /** `"<collection>@<offset>"` of an items page that answers no items under the full total, as a walk running dry does. */
  readonly emptyPages: Set<string>;
  /** Reset the corpus and every answer to the default instance. */
  reset(): void;
  close(): Promise<void>;
}

const UPDATED_AT = "2026-09-01T10:00:00Z";

async function startFakeMetabase(): Promise<FakeMetabase> {
  const requests: { method: string; path: string; query: URLSearchParams }[] = [];
  const fake: Omit<FakeMetabase, "origin" | "close"> = {
    requests,
    csvAnswers: new Map(),
    malformed: new Set(),
    collections: [],
    items: [],
    failingPages: new Set(),
    nullTotals: new Set(),
    emptyPages: new Set(),
    reset() {
      fake.csvAnswers.clear();
      fake.malformed.clear();
      fake.failingPages.clear();
      fake.nullTotals.clear();
      fake.emptyPages.clear();
      fake.collections = [...COLLECTIONS];
      fake.items = [...ITEMS];
    },
  };
  fake.reset();
  const server: Server = createServer((request: IncomingMessage, response) => {
    const url = new URL(request.url ?? "/", "http://fake");
    requests.push({ method: request.method ?? "GET", path: url.pathname, query: url.searchParams });
    const json = (value: unknown): void => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(value));
    };
    if (url.pathname === "/api/user/current") return json({ id: 1, email: "reader@example.com" });
    const archived = url.searchParams.get("archived") === "true";
    if (url.pathname === "/api/collection") return json([{ id: "root", name: "Our analytics" }, ...fake.collections]);
    const listing = /^\/api\/collection\/(root|\d+)\/items$/.exec(url.pathname);
    if (listing) {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (fake.failingPages.has(`${listing[1]}@${offset}`)) {
        response.statusCode = 500;
        return json({ message: "the listing failed" });
      }
      const collection = listing[1]!;
      const collectionId = collection === "root" ? null : Number(collection);
      const models = url.searchParams.getAll("models");
      const withDashboardQuestions = url.searchParams.get("show_dashboard_questions") === "true";
      const all = fake.items.filter(
        (item) =>
          item.collection_id === collectionId &&
          Boolean(item.archived) === archived &&
          models.includes(item.model) &&
          (withDashboardQuestions || item.dashboard_id === undefined),
      );
      const limit = Math.min(Number(url.searchParams.get("limit") ?? all.length), PAGE);
      const total = fake.nullTotals.has(collection) ? null : all.length;
      const data = fake.emptyPages.has(`${collection}@${offset}`) ? [] : all.slice(offset, offset + limit);
      return json({ total, data, limit, offset });
    }
    const card = /^\/api\/card\/(\d+)$/.exec(url.pathname);
    const item = card && fake.items.find((one) => one.model === "card" && one.id === Number(card[1]));
    if (item && fake.malformed.has(item.id)) return void response.end("<html>not a card</html>");
    if (item) {
      return json({ ...item, updated_at: UPDATED_AT, dataset_query: { native: { query: "select 1" } }, ...CARD_EXTRA[item.id] });
    }
    const dashboard = /^\/api\/dashboard\/(\d+)$/.exec(url.pathname);
    const board = dashboard && fake.items.find((one) => one.model === "dashboard" && one.id === Number(dashboard[1]));
    if (board && fake.malformed.has(board.id)) return void response.end("<html>not a dashboard</html>");
    if (board) {
      return json({ ...board, updated_at: UPDATED_AT, dashcards: [{ id: 1, card_id: 9, card: { name: "Revenue by region" } }] });
    }
    const csv = /^\/api\/card\/(\d+)\/query\/csv$/.exec(url.pathname);
    if (csv && request.method === "POST") {
      const answer = fake.csvAnswers.get(Number(csv[1]));
      if (typeof answer === "number") {
        response.statusCode = answer;
        return json({ error: "the question could not run", error_type: "invalid-query" });
      }
      if (answer === "not csv") {
        response.setHeader("content-type", "text/html");
        return void response.end("<html>a login page</html>");
      }
      response.setHeader("content-type", "text/csv");
      if (answer === "drop") {
        // The 200 and a first row are out; then the socket goes, as a query failing mid-stream does.
        response.write("total\n");
        return void setTimeout(() => response.socket?.destroy(), 20);
      }
      if (answer === "too large") return void response.end(Buffer.alloc(OVER_THE_CAP, "1"));
      return void response.end(typeof answer === "string" ? answer : "total\n4\n");
    }
    response.statusCode = 404;
    json({});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return Object.assign(fake, { origin, close: () => new Promise<void>((resolve) => server.close(() => resolve())) });
}

describeIntegration("Metabase: one read", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let metabase: FakeMetabase;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    metabase = await startFakeMetabase();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: "127.0.0.0/8" } });
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await metabase?.close();
    await google?.close();
  });

  beforeEach(() => {
    metabase.reset();
  });

  type Connected = { fixture: TestAccountFixture; connectionId: string };

  async function connect(label: string): Promise<Connected> {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `${label}-${newUuidV7()}`, email: `${label}@example.com` },
    });
    const connectResponse = await fetch(`${api.baseUrl}/api/dashboard/connections/token`, {
      method: "POST",
      headers: {
        origin: TEST_PUBLIC_ORIGIN,
        cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
        "x-moat8-vault": fixture.browser.vault!, [CSRF_HEADER]: fixture.browser.csrf!,
        "content-type": "application/json",
      },
      body: JSON.stringify({ source_type: "metabase", config: {}, token: "mb_key", instance_address: metabase.origin }),
    });
    expect(connectResponse.status).toBe(201);
    const { connection_id: connectionId } = connectWithTokenResponseSchema.parse(await connectResponse.json());
    return { fixture, connectionId };
  }

  it(
    "lists every page once, places a dashboard-only question by its dashboard, and runs no question that needs parameters",
    async () => {
      const { fixture, connectionId } = await connect("metabase-read");

      metabase.requests.length = 0;
      const now = new Date();
      await api.app.get(PulseService).pulse(fixture.scope, { manifestVersion: null }, now);
      const outcome = await api.app.get(RefreshService).readConnection(fixture.scope, connectionId, now);
      expect(outcome.kind).not.toBe("failed");

      const { rows } = await schema.query<{ path: string }>(
        "select path from manifest_files where vault_id = $1 and connection_id = $2 order by path",
        [fixture.scope.vaultId, connectionId],
      );
      // The instance segment is the host as the Exporter spells it; what follows it is the placement.
      expect(rows.map((row) => row.path.replace(/^metabase\/127\.0\.0\.1_\d+\//, ""))).toEqual([
        "dashboards/Finance/Sales__8.md",
        "questions/Finance/Filtered__10.md",
        "questions/Finance/Revenue by region__9.csv",
        "questions/Finance/Revenue by region__9.md",
        "questions/Finance/Revenue__7.csv",
        "questions/Finance/Revenue__7.md",
        "questions/Top level__1.csv",
        "questions/Top level__1.md",
      ]);

      // One collection list for the whole read, and the question that needs a value is never run.
      expect(metabase.requests.filter((request) => request.path === "/api/collection")).toHaveLength(1);
      expect(metabase.requests.some((request) => request.path === "/api/card/10/query/csv")).toBe(false);
      const listings = metabase.requests.filter((request) => request.path.endsWith("/items"));
      expect(listings.every((request) => request.query.get("show_dashboard_questions") === "true")).toBe(true);
      expect(listings.every((request) => request.query.getAll("models").sort().join() === "card,dashboard")).toBe(true);
    },
    60_000,
  );

  const HOUR = 3_600_000;
  let clockMs = Date.now();

  /** One pulse and one read two hours on, on a quick ladder so a `throttled` does not pause for a minute a rung. */
  async function readAgain(connected: Connected): Promise<string> {
    clockMs += 2 * HOUR;
    const now = new Date(clockMs);
    await api.app.get(PulseService).pulse(connected.fixture.scope, { manifestVersion: null }, now);
    const refresh = refreshWith(api.app, quickLadder());
    return (await refresh.readConnection(connected.fixture.scope, connected.connectionId, now)).kind;
  }

  /** The Connection's Manifest: each path after the instance segment, with the hash of what landed. */
  async function filesOf(connected: Connected): Promise<Map<string, string | null>> {
    const { rows } = await schema.query<{ path: string; content_hash: string | null }>(
      "select path, content_hash from manifest_files where vault_id = $1 and connection_id = $2",
      [connected.fixture.scope.vaultId, connected.connectionId],
    );
    return new Map(rows.map((row) => [row.path.replace(/^metabase\/127\.0\.0\.1_\d+\//, ""), row.content_hash]));
  }

  async function pathsOf(connected: Connected): Promise<string[]> {
    // Sorted here, not by the database's collation, so the expected lists compare in one order.
    return [...(await filesOf(connected)).keys()].sort();
  }

  const DEFAULT_PATHS = [
    "dashboards/Finance/Sales__8.md",
    "questions/Finance/Filtered__10.md",
    "questions/Finance/Revenue by region__9.csv",
    "questions/Finance/Revenue by region__9.md",
    "questions/Finance/Revenue__7.csv",
    "questions/Finance/Revenue__7.md",
    "questions/Top level__1.csv",
    "questions/Top level__1.md",
  ];

  describe("what the Vault holds, read after read", () => {
    it("mirrors nested collections as nested folders", async () => {
      metabase.collections = [
        { id: 2, name: "Finance", location: "/", parent_id: null },
        { id: 3, name: "Regional", location: "/2/", parent_id: 2 },
        { id: 4, name: "EMEA", location: "/2/3/", parent_id: 3 },
      ];
      metabase.items = [
        { id: 20, name: "Deep", model: "card", collection_id: 4 },
        { id: 21, name: "Board", model: "dashboard", collection_id: 3 },
      ];
      const connected = await connect("metabase-nested");
      expect(await readAgain(connected)).toBe("read");
      expect(await pathsOf(connected)).toEqual([
        "dashboards/Finance/Regional/Board__21.md",
        "questions/Finance/Regional/EMEA/Deep__20.csv",
        "questions/Finance/Regional/EMEA/Deep__20.md",
      ]);
    }, 60_000);

    it("reads an empty instance as a read with no files", async () => {
      metabase.collections = [];
      metabase.items = [];
      const connected = await connect("metabase-empty");
      expect(await readAgain(connected)).toBe("read");
      expect(await pathsOf(connected)).toEqual([]);
    }, 60_000);

    it("reads an empty root that Metabase answers with no total, and every other collection in full", async () => {
      metabase.items = metabase.items.filter((item) => item.collection_id !== null);
      metabase.nullTotals.add("root");
      const connected = await connect("metabase-null-root");
      expect(await readAgain(connected)).toBe("read");
      expect(await pathsOf(connected)).toEqual(DEFAULT_PATHS.filter((path) => !path.includes("Top level__1")));
    }, 60_000);

    it("reads a collection with no total in full, page after page, at the page size Metabase answered with", async () => {
      // Finance holds four items and the fake answers two a page whatever is asked, with no total.
      metabase.nullTotals.add("2");
      const connected = await connect("metabase-null-pages");
      expect(await readAgain(connected)).toBe("read");
      expect(await pathsOf(connected)).toEqual(DEFAULT_PATHS);
    }, 60_000);

    it("fails a read whose listing runs dry short of its total, retiring nothing", async () => {
      const connected = await connect("metabase-dry");
      expect(await readAgain(connected)).toBe("read");

      // Finance's second page comes back empty though its total says four: the walk is short, not complete.
      metabase.emptyPages.add("2@2");
      expect(await readAgain(connected)).toBe("failed");
      expect(await pathsOf(connected)).toEqual(DEFAULT_PATHS);
    }, 60_000);

    it("lists no CSV for a Metabase v0.63 question whose stage needs a value, and tries none", async () => {
      metabase.items = [{ id: 11, name: "Orders for a region", model: "card", collection_id: 2 }];
      const connected = await connect("metabase-v063-tags");
      metabase.requests.length = 0;
      expect(await readAgain(connected)).toBe("read");
      // The Manifest holds unretrievable entries too, so this also says no CSV was listed as one.
      expect(await pathsOf(connected)).toEqual(["questions/Finance/Orders for a region__11.md"]);
      expect(metabase.requests.some((request) => request.path === "/api/card/11/query/csv")).toBe(false);
    }, 60_000);

    it("retires an archived question and an archived dashboard", async () => {
      const connected = await connect("metabase-archived");
      expect(await readAgain(connected)).toBe("read");
      expect(await pathsOf(connected)).toEqual(DEFAULT_PATHS);

      metabase.items = metabase.items.map((item) => ((item.id === 7 || item.id === 8) ? { ...item, archived: true } : item));
      expect(await readAgain(connected)).toBe("read");
      expect(await pathsOf(connected)).toEqual(
        DEFAULT_PATHS.filter((path) => !path.includes("Revenue__7") && !path.includes("Sales__8")),
      );
    }, 60_000);

    it("moves a renamed and moved question's files, leaving no copy behind", async () => {
      const connected = await connect("metabase-moved");
      expect(await readAgain(connected)).toBe("read");

      metabase.items = metabase.items.map((item) => (item.id === 7 ? { ...item, name: "Income", collection_id: null } : item));
      expect(await readAgain(connected)).toBe("read");
      expect(await pathsOf(connected)).toEqual(
        [
          ...DEFAULT_PATHS.filter((path) => !path.includes("Revenue__7")),
          "questions/Income__7.csv",
          "questions/Income__7.md",
        ].sort(),
      );
    }, 60_000);

    it("retires a deleted question's files", async () => {
      const connected = await connect("metabase-deleted");
      expect(await readAgain(connected)).toBe("read");

      metabase.items = metabase.items.filter((item) => item.id !== 7);
      expect(await readAgain(connected)).toBe("read");
      expect(await pathsOf(connected)).toEqual(DEFAULT_PATHS.filter((path) => !path.includes("Revenue__7")));
    }, 60_000);

    it("retires nothing after a listing that failed mid-walk, and retires on the next whole one", async () => {
      const connected = await connect("metabase-partial");
      expect(await readAgain(connected)).toBe("read");

      // Top level is deleted — and the walk fails on Finance's second page, so it cannot know that.
      metabase.items = metabase.items.filter((item) => item.id !== 1);
      metabase.failingPages.add("2@2");
      expect(await readAgain(connected)).toBe("failed");
      expect(await pathsOf(connected)).toEqual(DEFAULT_PATHS);

      metabase.failingPages.clear();
      expect(await readAgain(connected)).toBe("read");
      expect(await pathsOf(connected)).toEqual(DEFAULT_PATHS.filter((path) => !path.includes("Top level__1")));
    }, 60_000);

    it("runs an unchanged question again on every read, so a new result lands", async () => {
      const connected = await connect("metabase-rerun");
      expect(await readAgain(connected)).toBe("read");
      const before = await filesOf(connected);

      metabase.csvAnswers.set(7, "total\n5\n");
      expect(await readAgain(connected)).toBe("read");
      const after = await filesOf(connected);
      expect(after.get("questions/Finance/Revenue__7.csv")).toBeTruthy();
      expect(after.get("questions/Finance/Revenue__7.csv")).not.toBe(before.get("questions/Finance/Revenue__7.csv"));
      // The card itself did not change, so its Markdown did not either.
      expect(after.get("questions/Finance/Revenue__7.md")).toBe(before.get("questions/Finance/Revenue__7.md"));
    }, 60_000);
  });

  describe("each CSV failure is its own outcome", () => {
    const REVENUE_CSV = "questions/Finance/Revenue__7.csv";

    async function csvRowOf(connected: Connected) {
      const { rows } = await schema.query<{ path: string; content_hash: string | null; unretrievable_code: string | null }>(
        "select path, content_hash, unretrievable_code from manifest_files where vault_id = $1 and connection_id = $2",
        [connected.fixture.scope.vaultId, connected.connectionId],
      );
      return rows.find((row) => row.path.endsWith(REVENUE_CSV));
    }

    async function stateOf(connected: { connectionId: string }): Promise<string | undefined> {
      const { rows } = await schema.query<{ state: string }>("select state from connections where id = $1", [connected.connectionId]);
      return rows[0]?.state;
    }

    it("a question whose query fails (400) is listed but never delivered, and the read succeeds", async () => {
      const connected = await connect("metabase-400");
      metabase.csvAnswers.set(7, 400);
      expect(await readAgain(connected)).toBe("read");
      expect(await csvRowOf(connected)).toMatchObject({ content_hash: null, unretrievable_code: "refused_by_source" });
      expect(await stateOf(connected)).toBe("active");
    }, 60_000);

    it("a CSV over the cap is listed as too large, not truncated", async () => {
      const connected = await connect("metabase-too-large");
      metabase.csvAnswers.set(7, "too large");
      expect(await readAgain(connected)).toBe("read");
      expect(await csvRowOf(connected)).toMatchObject({ content_hash: null, unretrievable_code: "too_large" });
    }, 60_000);

    it("403 (view without download) keeps the CSV listed as refused and still retires a deleted question", async () => {
      const connected = await connect("metabase-403");
      expect(await readAgain(connected)).toBe("read");
      const landed = await csvRowOf(connected);
      expect(landed?.content_hash).toBeTruthy();

      metabase.csvAnswers.set(7, 403);
      metabase.items = metabase.items.filter((item) => item.id !== 1);
      expect(await readAgain(connected)).toBe("read");
      // The result already landed is kept; the row now says why it is not refreshed.
      expect(await csvRowOf(connected)).toMatchObject({ content_hash: landed?.content_hash, unretrievable_code: "refused_by_source" });
      // A question the key may view but not download keeps the read's deletion permit.
      expect(await pathsOf(connected)).toEqual(DEFAULT_PATHS.filter((path) => !path.includes("Top level__1")));
      expect(await stateOf(connected)).toBe("active");
    }, 60_000);

    it("a 200 that is not CSV lists the CSV without a body, and the read succeeds", async () => {
      const connected = await connect("metabase-not-csv");
      metabase.csvAnswers.set(7, "not csv");
      expect(await readAgain(connected)).toBe("read");
      expect(await csvRowOf(connected)).toMatchObject({ content_hash: null, unretrievable_code: "refused_by_source" });
      expect(await stateOf(connected)).toBe("active");
    }, 60_000);

    it.each([
      ["a card", 7, "Revenue__7"],
      ["a dashboard", 8, "Sales__8"],
    ] as const)("%s that is not JSON is skipped, and the read succeeds", async (_, id, name) => {
      const connected = await connect("metabase-bad-object");
      metabase.malformed.add(id);
      expect(await readAgain(connected)).toBe("read");
      // With no answer there is no name and no folder to list it under, so it is skipped, not listed.
      expect(await pathsOf(connected)).toEqual(DEFAULT_PATHS.filter((path) => !path.includes(name)));
      expect(await stateOf(connected)).toBe("active");
    }, 60_000);

    it("404 is gone: the CSV already landed is retired", async () => {
      const connected = await connect("metabase-404");
      expect(await readAgain(connected)).toBe("read");
      expect(await csvRowOf(connected)).toBeDefined();

      metabase.csvAnswers.set(7, 404);
      expect(await readAgain(connected)).toBe("read");
      expect(await csvRowOf(connected)).toBeUndefined();
    }, 60_000);

    it.each([
      ["a 5xx", 502],
      ["a connection dropped mid-stream after the 200", "drop"],
    ] as const)("%s is retried, never listed as lost: the next read delivers it", async (_, answer) => {
      const connected = await connect("metabase-retry");
      metabase.csvAnswers.set(7, answer);
      expect(await readAgain(connected)).toBe("read");
      expect(await csvRowOf(connected)).toBeUndefined();
      expect(await stateOf(connected)).toBe("active");

      metabase.csvAnswers.delete(7);
      expect(await readAgain(connected)).toBe("read");
      expect((await csvRowOf(connected))?.content_hash).toBeTruthy();
    }, 60_000);

    it("401 marks the Connection as needing a new key", async () => {
      const connected = await connect("metabase-401");
      metabase.csvAnswers.set(7, 401);
      expect(await readAgain(connected)).toBe("failed");
      expect(await stateOf(connected)).toBe("needs_reconnect");
    }, 60_000);

    it("429 throttles the whole read rather than skipping the one question, and the Connection stays", async () => {
      const connected = await connect("metabase-429");
      metabase.csvAnswers.set(7, 429);
      expect(await readAgain(connected)).toBe("failed");
      expect(await stateOf(connected)).toBe("active");
    }, 60_000);
  });
});
