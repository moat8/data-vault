import { createServer } from "node:http";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/** Synthetic documented REST shapes, not evidence of a live OAuth grant or provider behaviour. */
export const AIRTABLE_TEST_USER = { id: "usrLPjq0LgeZ2Nn5", email: "grace@example.test" };
export const AIRTABLE_TEST_BASE = { id: "appQd5Yl6Bxa3Cxk", name: "Product Launch", permissionLevel: "read" };
export const AIRTABLE_TEST_TABLE = { id: "tblRx1vBTG2u9wF6", name: "Launch Tasks", fields: [{ name: "Task", type: "singleLineText" }], views: [] };
export const AIRTABLE_TEST_RECORD = { id: "recAB12CD34EF56g", createdTime: "2025-09-01T10:00:00Z", fields: { Task: "Draft the launch announcement", Done: false, Count: 0 } };
export const AIRTABLE_TEST_COMMENT = { id: "comMN34OP56QR78s", text: "Add the press contact list before sending.", createdTime: "2025-09-02T12:00:00Z", lastUpdatedTime: null, author: { id: AIRTABLE_TEST_USER.id, name: "Grace", email: AIRTABLE_TEST_USER.email } };
export const AIRTABLE_TEST_ACCESS_TOKEN = "synthetic-airtable-access";
export const AIRTABLE_RECORD_ROUTE = `/v0/${AIRTABLE_TEST_BASE.id}/${AIRTABLE_TEST_TABLE.id}`;
export const AIRTABLE_COMMENT_ROUTE = `${AIRTABLE_RECORD_ROUTE}/${AIRTABLE_TEST_RECORD.id}/comments`;

export interface AirtableTestReply { readonly body: unknown; readonly status?: number; readonly headers?: Record<string, string> }
export interface AirtableTestCall { readonly method: string; readonly url: URL; readonly authorization: string | undefined }

export async function startFakeAirtable(before?: (call: AirtableTestCall) => void) {
  const calls: AirtableTestCall[] = [];
  const overrides = new Map<string, AirtableTestReply>();
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const call = { method: request.method!, url, authorization: request.headers.authorization };
    calls.push(call);
    before?.(call);
    let reply: AirtableTestReply;
    if (request.headers.authorization !== `Bearer ${AIRTABLE_TEST_ACCESS_TOKEN}`) reply = { status: 401, body: {} };
    else if (overrides.has(url.pathname)) reply = overrides.get(url.pathname)!;
    else {
      switch (url.pathname) {
        case "/v0/meta/whoami": reply = { body: AIRTABLE_TEST_USER }; break;
        case "/v0/meta/bases": reply = { body: { bases: [AIRTABLE_TEST_BASE] } }; break;
        case `/v0/meta/bases/${AIRTABLE_TEST_BASE.id}/tables`: reply = { body: { tables: [AIRTABLE_TEST_TABLE] } }; break;
        case AIRTABLE_RECORD_ROUTE: reply = { body: { records: [AIRTABLE_TEST_RECORD] } }; break;
        case AIRTABLE_COMMENT_ROUTE: reply = { body: { comments: [AIRTABLE_TEST_COMMENT] } }; break;
        default: reply = { status: 404, body: {} };
      }
    }
    response.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
    response.end(JSON.stringify(reply.body));
  });
  const { url: origin } = await listenOnEphemeralPort(server, "fake Airtable");
  return {
    origin, calls,
    reply: (path: string, reply: AirtableTestReply) => { overrides.set(path, reply); },
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); },
  };
}
