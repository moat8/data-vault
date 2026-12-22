import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FRESHDESK } from "../src/modules/ingestion/sources/freshdesk/freshdesk.js";
import { ZENDESK } from "../src/modules/ingestion/sources/zendesk/zendesk.js";
import { SALESFORCE } from "../src/modules/ingestion/sources/salesforce/salesforce.js";
import { ZOHO_CRM } from "../src/modules/ingestion/sources/zoho-crm/zoho-crm.js";
import { SERVICENOW } from "../src/modules/ingestion/sources/servicenow/servicenow.js";
import { FRESHDESK_FIXTURE } from "./fixtures/experimental/freshdesk.js";
import { ZENDESK_FIXTURE } from "./fixtures/experimental/zendesk.js";
import { SALESFORCE_FIXTURE } from "./fixtures/experimental/salesforce.js";
import { ZOHO_CRM_FIXTURE } from "./fixtures/experimental/zoho-crm.js";
import { SERVICENOW_FIXTURE } from "./fixtures/experimental/servicenow.js";
import { defineExperimentalSource, type ExperimentalSourceRow } from "../src/modules/ingestion/vendored/experimental-source.js";
import type { ExperimentalFixture } from "./fixtures/experimental/index.js";
import { airweaveBackendDir, describeWithFork } from "./support/airweave-fork.js";
import { harness, scope, CONNECTION_ID, silenceNestLogger } from "./support/experimental-harness.js";
import { startFakeProvider, routed, type FakeProvider, type RouteMap, type ProviderAnswer, type ProviderHandler, type RecordedRequest } from "./support/fake-vendored-provider.js";
const loop = vi.hoisted(() => ({
  host: "",
  realHosts: [] as string[],
  frames: [] as Buffer[]
}));
vi.mock(import("node:child_process"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      if (args[1]?.includes("moat8_source_worker")) {
        const output = child.stdio[3] as import("node:stream").Readable | null;
        output?.on("data", (chunk: Buffer) => loop.frames.push(Buffer.from(chunk)));
      }
      return child;
    }) as typeof actual.spawn
  };
});
vi.mock(import("../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("./support/vendored-under-test.js");
  return {
    ...actual,
    FetchHttpTransport: toLoopback(actual.FetchHttpTransport, host => loop.realHosts.includes(host), loop)
  };
});
const pairs = [[FRESHDESK, FRESHDESK_FIXTURE], [ZENDESK, ZENDESK_FIXTURE], [SALESFORCE, SALESFORCE_FIXTURE], [ZOHO_CRM, ZOHO_CRM_FIXTURE], [SERVICENOW, SERVICENOW_FIXTURE]] as const;
let provider: FakeProvider | undefined;
beforeEach(() => { silenceNestLogger(); loop.frames = []; });
afterEach(async () => {
  loop.host = "";
  await provider?.close();
  provider = undefined;
});
async function read(row: ExperimentalSourceRow, fixture: ExperimentalFixture, routes: RouteMap = fixture.routes) {
  provider = await startFakeProvider(routed(routes));
  loop.host = provider.host;
  loop.realHosts = [new URL(fixture.origin!).host];
  const plugin = defineExperimentalSource(row, { backendDir: airweaveBackendDir()! });
  const h = harness(plugin, fixture.account.account, fixture.config ?? {}, {
    origin: fixture.origin,
    binding: fixture.binding,
    credentialOwner: fixture.account.credentialOwner
  });
  const stored: import("../src/modules/export/exporter.js").ExportedFile[] = [];
  const result = await h.runtime.read(scope, {
    connectionId: CONNECTION_ID,
    store: async (file) => void stored.push(file)
  });
  return {
    ...result,
    files: stored,
    requests: provider.requests,
    plugin,
    ...h
  };
}
const answer = (value: unknown) => ({ body: JSON.stringify(value) });
const params = (request: RecordedRequest) => new URL(request.path, "https://fixture.invalid").searchParams;
describeWithFork("tenant real worker / Runtime / Exporter", () => {
  it("Zendesk retains phone-only users without an email", async () => {
    const r = await read(ZENDESK, ZENDESK_FIXTURE, {
      ...ZENDESK_FIXTURE.routes,
      "GET /api/v2/users.json": answer({ users: [
        { id: 2, name: "Phone only", phone: "+15550001111", details: "Phone user prose" },
        { id: 5, name: "Null email", email: null, phone: "+15550002222" }
      ], meta: { has_more: false } })
    });
    expect(r.enumeration.result.outcome, JSON.stringify(r.enumeration.result)).toBe("completed");
    expect(r.files.some(f => f.object.path.endsWith("/user/Phone only__2.md") && Buffer.from(f.content!).toString().includes("Phone user prose"))).toBe(true);
    expect(r.files.some(f => f.object.path.endsWith("/user/Null email__5.md"))).toBe(true);
  });
  it("Zendesk worker frames retain only finite attachment metadata", async () => {
    const privateUrl = "https://attacker.invalid/CAPABILITY";
    const r = await read(ZENDESK, ZENDESK_FIXTURE, {
      ...ZENDESK_FIXTURE.routes,
      "GET /api/v2/tickets/3/comments.json": answer({ comments: [{ id: 4, body: "Comment prose", attachments: [{
        id: 8, file_name: "report.pdf", content_type: "application/pdf", size: 42,
        content_url: privateUrl, url: privateUrl, mapped_content_url: privateUrl,
        thumbnails: [{ content_url: privateUrl }]
      }] }], meta: { has_more: false } })
    });
    expect(r.enumeration.result.outcome, JSON.stringify(r.enumeration.result)).toBe("completed");
    const transcript = Buffer.concat(loop.frames).toString();
    expect(transcript).not.toContain(privateUrl);
    const entities = transcript.trim().split("\n").map(line => JSON.parse(line)).filter(frame => frame.kind === "entity");
    const comment = entities.find(frame => frame.entity?.attachments);
    expect(comment?.entity.attachments).toEqual([{ id: 8, file_name: "report.pdf", content_type: "application/pdf", size: 42 }]);
  });
  it("Freshdesk preserves historical query on both ticket walks and follows nonfull conversations Link", async () => {
    const origin = FRESHDESK_FIXTURE.origin!;
    const routes = {
      ...FRESHDESK_FIXTURE.routes,
      "GET /api/v2/tickets/3/conversations": (request: RecordedRequest) => params(request).get("page") === "2" ? answer([
        {
          id: 8,
          body_text: "Last conversation"
        }
      ]) : {
        ...answer([
          {
            id: 4,
            body_text: "First conversation"
          }
        ]),
        headers: { link: `<${origin}/api/v2/tickets/3/conversations?page=2>; rel="next"` }
      }
    };
    const r = await read(FRESHDESK, FRESHDESK_FIXTURE, routes);
    expect(r.enumeration.result.outcome, JSON.stringify(r.enumeration.result)).toBe("completed");
    expect(r.files.some(f => Buffer.from(f.content!).toString().includes("Last conversation"))).toBe(true);
    const tickets = r.requests.filter(r => r.path.startsWith("/api/v2/tickets?"));
    expect(tickets).toHaveLength(2);
    for (const request of tickets) {
      expect(params(request).get("updated_since")).toBe("1970-01-01T00:00:00Z");
      expect(params(request).get("include")).toBe("description");
    }
  });
  it("Freshdesk refusal of one conversation stays visible while the next ticket is read", async () => {
    const routes = {
      ...FRESHDESK_FIXTURE.routes,
      "GET /api/v2/tickets": answer([
        {
          id: 3,
          subject: "First"
        },
        {
          id: 9,
          subject: "Next"
        }
      ]),
      "GET /api/v2/tickets/3/conversations": { status: 403 },
      "GET /api/v2/tickets/9/conversations": answer([
        {
          id: 10,
          body_text: "Next ticket reply"
        }
      ])
    };
    const r = await read(FRESHDESK, FRESHDESK_FIXTURE, routes);
    expect(r.enumeration.result.outcome).toBe("failed");
    expect(r.files.some(f => Buffer.from(f.content!).toString().includes("Next ticket reply"))).toBe(true);
  });
  it("Freshdesk ticket page300 ceiling is a visible short read", async () => {
    const origin = FRESHDESK_FIXTURE.origin!;
    const routes = {
      ...FRESHDESK_FIXTURE.empty!.routes,
      "GET /api/v2/tickets": (request: RecordedRequest) => {
        const page = Number(params(request).get("page") ?? 1);
        return {
          ...answer([
            {
              id: page,
              subject: `Ticket ${page}`
            }
          ]),
          headers: { link: `<${origin}/api/v2/tickets?page=${page + 1}>; rel="next"` }
        };
      }
    };
    const r = await read(FRESHDESK, FRESHDESK_FIXTURE, routes);
    expect(r.enumeration.result.outcome).toBe("failed");
    expect(r.files).toHaveLength(300);
    expect(r.requests.filter(r => r.path.startsWith("/api/v2/tickets?"))).toHaveLength(300);
  });
  it("Zendesk comments map their own second-page sideload users and never fetch attachment content", async () => {
    const origin = ZENDESK_FIXTURE.origin!;
    const routes = {
      ...ZENDESK_FIXTURE.routes,
      "GET /api/v2/tickets/3/comments.json": (request: RecordedRequest) => params(request).has("page[after]") ? answer({
        comments: [
          {
            id: 8,
            body: "Last comment",
            author_id: 99
          }
        ],
        users: [
          {
            id: 99,
            name: "Second Page Agent"
          }
        ],
        meta: { has_more: false }
      }) : answer({
        comments: [
          {
            id: 4,
            body: "First comment"
          }
        ],
        users: [],
        meta: { has_more: true },
        links: { next: `${origin}/api/v2/tickets/3/comments.json?page[after]=opaque&include=users` }
      })
    };
    const r = await read(ZENDESK, ZENDESK_FIXTURE, routes);
    expect(r.enumeration.result.outcome, JSON.stringify(r.enumeration.result)).toBe("completed");
    const body = r.files.map(f => Buffer.from(f.content!).toString()).join("\n");
    expect(body).toContain("Second Page Agent");
    expect(r.requests.filter(r => r.path.includes("comments.json"))).toHaveLength(2);
    expect(r.requests.some(r => r.path.includes("attachment"))).toBe(false);
    expect(r.requests.find(r => r.path.startsWith("/api/v2/tickets.json"))!.path).toContain("page%5Bsize%5D=100");
  });
  it("Salesforce continuation clears SOQL and every retained type reaches its second page", async () => {
    const routes: Record<string, ProviderAnswer | ProviderHandler> = {
      ...SALESFORCE_FIXTURE.routes,
      "GET /services/data/v58.0/query": (request: RecordedRequest) => {
        const object = params(request).get("q")!.split(" FROM ")[1];
        return answer({
          records: [],
          done: false,
          nextRecordsUrl: `/services/data/v58.0/query/${object}-cursor`
        });
      }
    };
    for (const [object, id] of [["Account", "001000000000002"], ["Contact", "003000000000002"], ["Opportunity", "006000000000002"]])
      routes[`GET /services/data/v58.0/query/${object}-cursor`] = answer({
        records: [
          {
            Id: id,
            Name: `Last ${object}`,
            Description: "Last page prose"
          }
        ],
        done: true
      });
    const r = await read(SALESFORCE, SALESFORCE_FIXTURE, routes);
    expect(r.enumeration.result.outcome, JSON.stringify(r.enumeration.result)).toBe("completed");
    expect(r.files).toHaveLength(3);
    for (const request of r.requests.filter(r => r.path.includes("-cursor")))
      expect(params(request).has("q")).toBe(false);
  });
  it("Salesforce daily allocation403 is throttled and does not kill the Connection", async () => {
    const routes = {
      ...SALESFORCE_FIXTURE.routes,
      "GET /services/data/v58.0/query": {
        status: 403,
        headers: { "retry-after": "86400" },
        body: "[{\"errorCode\":\"REQUEST_LIMIT_EXCEEDED\",\"message\":\"allocation exhausted\"}]"
      }
    };
    const r = await read(SALESFORCE, SALESFORCE_FIXTURE, routes);
    expect(r.enumeration.result).toMatchObject({
      outcome: "failed",
      kind: "throttled"
    });
    expect(r.state.current).toBe("active");
  });
  it("Zoho realworker credit429 is throttled and every module uses actual v8 cursor/fields", async () => {
    const routes = {
      ...ZOHO_CRM_FIXTURE.routes,
      "GET /crm/v8/Accounts": {
        status: 429,
        headers: { "retry-after": "86400" },
        body: "{\"code\":\"TOO_MANY_REQUESTS\"}"
      }
    };
    const r = await read(ZOHO_CRM, ZOHO_CRM_FIXTURE, routes);
    expect(r.enumeration.result).toMatchObject({
      outcome: "failed",
      kind: "throttled"
    });
    expect(r.state.current).toBe("active");
  });
  it("Zoho all eight modules reach their second token page and refused module stays visible", async () => {
    const routes = { ...ZOHO_CRM_FIXTURE.routes };
    for (const module of ["Accounts", "Contacts", "Deals", "Leads", "Products", "Quotes", "Sales_Orders", "Invoices"]) {
      const existing = routes["GET /crm/v8/" + module]!;
      routes["GET /crm/v8/" + module] = (request: RecordedRequest) => {
        expect(params(request).has("fields")).toBe(true);
        return params(request).get("page_token") === "opaque-token" ? existing as ReturnType<typeof answer> : answer({
          data: [
            {
              id: "99",
              Account_Name: "First",
              Full_Name: "First",
              Last_Name: "First",
              Deal_Name: "First",
              Product_Name: "First",
              Subject: "First"
            }
          ],
          info: {
            more_records: true,
            next_page_token: "opaque-token"
          }
        });
      };
    }
    const r = await read(ZOHO_CRM, ZOHO_CRM_FIXTURE, routes);
    expect(r.enumeration.result.outcome, JSON.stringify(r.enumeration.result)).toBe("completed");
    expect(r.files).toHaveLength(16);
    expect(r.requests.filter(r => params(r).get("page_token") === "opaque-token")).toHaveLength(8);
  });
  it("ServiceNow uses fixed stable Table API sort with raw/display all values", async () => {
    const r = await read(SERVICENOW, SERVICENOW_FIXTURE);
    expect(r.enumeration.result.outcome, JSON.stringify(r.enumeration.result)).toBe("completed");
    for (const request of r.requests) {
      expect(params(request).get("sysparm_query")).toBe("ORDERBYsys_created_on^ORDERBYsys_id");
      expect(params(request).get("sysparm_display_value")).toBe("all");
      expect(params(request).has("sysparm_order_by")).toBe(false);
    }
    expect(Buffer.from(r.files[0]!.content!).toString()).toContain("Assigned Agent");
    expect(Buffer.from(r.files[1]!.content!).toString()).toContain("```html");
  });
  it("Freshdesk pages nested solution articles through a nonfull last Link", async () => {
    const origin = FRESHDESK_FIXTURE.origin!;
    const routes = {
      ...FRESHDESK_FIXTURE.routes,
      "GET /api/v2/solutions/folders/6/subfolders": answer([
        {
          id: 8,
          name: "Nested"
        }
      ]),
      "GET /api/v2/solutions/folders/8/subfolders": answer([]),
      "GET /api/v2/solutions/folders/8/articles": (request: RecordedRequest) => params(request).get("page") === "2" ? answer([
        {
          id: 10,
          title: "Last nested article",
          description_text: "Nested last page prose"
        }
      ]) : {
        ...answer([
          {
            id: 9,
            title: "First nested article"
          }
        ]),
        headers: { link: `<${origin}/api/v2/solutions/folders/8/articles?page=2>; rel="next"` }
      }
    };
    const r = await read(FRESHDESK, FRESHDESK_FIXTURE, routes);
    expect(r.enumeration.result.outcome, JSON.stringify(r.enumeration.result)).toBe("completed");
    expect(r.files.some(f => Buffer.from(f.content!).toString().includes("Nested last page prose"))).toBe(true);
    expect(r.requests.filter(r => r.path.startsWith("/api/v2/solutions/folders/8/articles"))).toHaveLength(2);
  });
  it("Zendesk retains endpoint cursor beyond the offset ceiling and refuses foreign continuation", async () => {
    const origin = ZENDESK_FIXTURE.origin!;
    const routes = {
      ...ZENDESK_FIXTURE.empty!.routes,
      "GET /api/v2/users.json": (request: RecordedRequest) => params(request).get("page[after]") === "after10000" ? answer({
        users: [
          {
            id: 20000,
            name: "Beyond offset ceiling",
            email: "invented@example.invalid"
          }
        ],
        meta: { has_more: true },
        links: { next: "https://foreign.zendesk.com/api/v2/users.json?page[after]=foreign" }
      }) : answer({
        users: [],
        meta: { has_more: true },
        links: { next: `${origin}/api/v2/users.json?page[after]=after10000` }
      })
    };
    const r = await read(ZENDESK, ZENDESK_FIXTURE, routes);
    expect(r.enumeration.result.outcome).toBe("failed");
    expect(r.files).toHaveLength(1);
    expect(r.requests.filter(r => r.path.startsWith("/api/v2/users.json"))).toHaveLength(2);
    expect(r.files[0]!.object.path).toContain("Beyond offset ceiling");
  });
  it("Zendesk excludes only closed tickets when selected and leaves denied comment partial visible", async () => {
    const routes = {
      ...ZENDESK_FIXTURE.routes,
      "GET /api/v2/tickets.json": answer({
        tickets: [
          {
            id: 3,
            subject: "Closed",
            status: "closed"
          },
          {
            id: 9,
            subject: "Open",
            status: "open"
          }
        ],
        meta: { has_more: false }
      }),
      "GET /api/v2/tickets/9/comments.json": { status: 403 }
    };
    const r = await read(ZENDESK, {
      ...ZENDESK_FIXTURE,
      config: { exclude_closed_tickets: true }
    }, routes);
    expect(r.enumeration.result.outcome).toBe("failed");
    expect(r.files.some(f => f.object.path.includes("Closed"))).toBe(false);
    expect(r.requests.some(r => r.path.includes("/tickets/3/comments"))).toBe(false);
    expect(r.files.some(f => f.object.path.includes("Open"))).toBe(true);
  });
  it.each(["https://foreign.my.salesforce.com/services/data/v58.0/query/cursor", "/services/data/v58.0/query/cursor?steal=true", "/services/data/v58.0/query/../../secret"])("Salesforce refuses malformed continuation %s before another request", async (nextRecordsUrl) => {
    const r = await read(SALESFORCE, SALESFORCE_FIXTURE, {
      ...SALESFORCE_FIXTURE.routes,
      "GET /services/data/v58.0/query": answer({
        records: [],
        done: false,
        nextRecordsUrl
      })
    });
    expect(r.enumeration.result.outcome).toBe("failed");
    expect(r.requests.filter(r => r.path.includes("/query"))).toHaveLength(1);
  });
  it("Salesforce Describe filters arbitrary names and visibly refuses denied Id", async () => {
    const routes = {
      ...SALESFORCE_FIXTURE.empty!.routes,
      "GET /services/data/v58.0/sobjects/Account/describe": answer({ fields: [
          { name: "Id" },
          { name: "Name" },
          { name: "Secret__c" },
          { name: "Injected FROM User" }
        ] }),
      "GET /services/data/v58.0/sobjects/Contact/describe": answer({ fields: [
          {
            name: "Id",
            queryable: false
          },
          { name: "Description" }
        ] })
    };
    const r = await read(SALESFORCE, SALESFORCE_FIXTURE, routes);
    expect(r.enumeration.result.outcome).toBe("failed");
    const queries = r.requests.filter(r => r.path.startsWith("/services/data/v58.0/query?"));
    expect(queries).toHaveLength(1);
    expect(params(queries[0]!).get("q")).toBe("SELECT Id, Name FROM Account");
  });
  it.each([undefined, "opaque"])("Zoho refuses missing or repeated cursor %s", async (next_page_token) => {
    const r = await read(ZOHO_CRM, ZOHO_CRM_FIXTURE, {
      ...ZOHO_CRM_FIXTURE.routes,
      "GET /crm/v8/Accounts": answer({
        data: [
          {
            id: "99",
            Account_Name: "Before cursor refusal"
          }
        ],
        info: {
          more_records: true,
          next_page_token
        }
      })
    });
    expect(r.enumeration.result.outcome).toBe("failed");
    expect(r.requests.filter(r => r.path.startsWith("/crm/v8/Accounts"))).toHaveLength(next_page_token ? 2 : 1);
  });
  it("Zoho denied module remains a visibly partial prefix", async () => {
    const r = await read(ZOHO_CRM, ZOHO_CRM_FIXTURE, {
      ...ZOHO_CRM_FIXTURE.routes,
      "GET /crm/v8/Deals": { status: 403 }
    });
    expect(r.enumeration.result).toMatchObject({
      outcome: "failed",
      kind: "forbidden"
    });
    expect(r.files).toHaveLength(2);
    expect(r.state.current).toBe("active");
  });
  it("ServiceNow tied dates reach the second offset page with a fixed sys_id tie-break", async () => {
    const first = Array.from({ length: 1000 }, (_, index) => ({
      sys_id: (index + 1).toString(16).padStart(32, "0"),
      number: `INC${index + 1}`,
      sys_created_on: {
        value: "2020-01-01 00:00:00",
        display_value: "2020-01-01 00:00:00"
      }
    }));
    const routes = {
      ...SERVICENOW_FIXTURE.empty!.routes,
      "GET /api/now/table/incident": (request: RecordedRequest) => answer({ result: params(request).get("sysparm_offset") === "1000" ? [
          {
            sys_id: "000000000000000000000000000003e9",
            number: "Last tied incident",
            sys_created_on: {
              value: "2020-01-01 00:00:00",
              display_value: "2020-01-01 00:00:00"
            }
          }
        ] : first })
    };
    const r = await read(SERVICENOW, SERVICENOW_FIXTURE, routes);
    expect(r.enumeration.result.outcome, JSON.stringify(r.enumeration.result)).toBe("completed");
    expect(r.files).toHaveLength(1001);
    const requests = r.requests.filter(r => r.path.startsWith("/api/now/table/incident"));
    expect(requests.map(r => params(r).get("sysparm_offset"))).toEqual(["0", "1000"]);
    for (const request of requests)
      expect(params(request).get("sysparm_query")).toBe("ORDERBYsys_created_on^ORDERBYsys_id");
  });
  it.each(["incident", "kb_knowledge", "change_request", "problem", "sc_cat_item"])("ServiceNow denied %s is visible and cannot supply a caller sort", async (table) => {
    expect(SERVICENOW.configSchema!.safeParse({ sysparm_query: "ORDERBYpassword" }).success).toBe(false);
    const r = await read(SERVICENOW, SERVICENOW_FIXTURE, {
      ...SERVICENOW_FIXTURE.routes,
      ["GET /api/now/table/" + table]: { status: 403 }
    });
    expect(r.enumeration.result).toMatchObject({
      outcome: "failed",
      kind: "forbidden"
    });
    expect(r.files).toHaveLength(["incident", "kb_knowledge", "change_request", "problem", "sc_cat_item"].indexOf(table));
    expect(r.state.current).toBe("active");
  });
  it.each(pairs)("%s rejects malformed supplied timestamp without inventing modification time", async (row, fixture) => {
    const routes = { ...fixture.routes };
    const targets: Record<string, [
      string,
      unknown
    ]> = {
      freshdesk: ["GET /api/v2/companies", [
          {
            id: 1,
            name: "Malformed",
            created_at: "not-a-date"
          }
        ]],
      zendesk: [
        "GET /api/v2/organizations.json",
        {
          organizations: [
            {
              id: 1,
              name: "Malformed",
              created_at: "not-a-date"
            }
          ],
          meta: { has_more: false }
        }
      ],
      salesforce: [
        "GET /services/data/v58.0/query",
        {
          records: [
            {
              Id: "001000000000001",
              Name: "Malformed",
              CreatedDate: "not-a-date"
            }
          ],
          done: true
        }
      ],
      zoho_crm: [
        "GET /crm/v8/Accounts",
        {
          data: [
            {
              id: "1",
              Account_Name: "Malformed",
              Created_Time: "not-a-date"
            }
          ],
          info: { more_records: false }
        }
      ],
      servicenow: [
        "GET /api/now/table/incident",
        { result: [
            {
              sys_id: "00000000000000000000000000000001",
              number: "Malformed",
              sys_created_on: {
                value: "not-a-date",
                display_value: "not-a-date"
              }
            }
          ] }
      ]
    };
    const [route, body] = targets[row.sourceType]!;
    routes[route] = answer(body);
    const r = await read(row, fixture, routes);
    expect(r.enumeration.result.outcome).toBe("failed");
    expect(r.files).toHaveLength(0);
  });
  it("Freshdesk HTML fallback and alternate representations are fenced even with long backtick runs", async () => {
    const payload = "<script>danger</script>\n`````\n<img src=x onerror=bad>";
    const r = await read(FRESHDESK, FRESHDESK_FIXTURE, {
      ...FRESHDESK_FIXTURE.routes,
      "GET /api/v2/tickets": answer([
        {
          id: 3,
          subject: "<img src=x onerror=title>",
          description_text: "Plain alternative",
          description: payload
        }
      ]),
      "GET /api/v2/tickets/3/conversations": answer([
        {
          id: 4,
          body: payload
        }
      ])
    });
    expect(r.enumeration.result.outcome).toBe("completed");
    for (const kind of ["ticket", "conversation"]) {
      const file = r.files.find(file => file.object.path.includes("/" + kind + "/"))!;
      const text = Buffer.from(file.content!).toString();
      expect(text).toContain("``````html\n" + payload + "\n``````");
      expect(text.split("\n")[0]).not.toContain("<img");
    }
  });
  it("Zendesk alternate html_body sidecar remains inert beside genuine plain body", async () => {
    const r = await read(ZENDESK, ZENDESK_FIXTURE);
    const comment = r.files.find(file => file.object.path.includes("/comment/"))!;
    const text = Buffer.from(comment.content!).toString();
    expect(text).toContain("```html\n<script>sidecar</script>\n```");
    expect(text).toContain("```text\nComment prose\n```");
  });
  it("ServiceNow knowledge HTML and catalog description retain explicit inert media", async () => {
    const payload = "<script>danger</script><img src=x onerror=bad>";
    const r = await read(SERVICENOW, SERVICENOW_FIXTURE, {
      ...SERVICENOW_FIXTURE.routes,
      "GET /api/now/table/kb_knowledge": answer({ result: [
          {
            sys_id: "00000000000000000000000000000002",
            number: "KB",
            text: payload
          }
        ] }),
      "GET /api/now/table/sc_cat_item": answer({ result: [
          {
            sys_id: "00000000000000000000000000000005",
            name: "Catalog",
            description: payload
          }
        ] })
    });
    expect(r.enumeration.result.outcome).toBe("completed");
    for (const kind of ["knowledgearticle", "catalogitem"]) {
      const file = r.files.find(file => file.object.path.includes("/" + kind + "/"))!;
      expect(Buffer.from(file.content!).toString()).toContain("```html\n" + payload + "\n```");
    }
  });
});
