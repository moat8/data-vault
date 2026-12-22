import { createServer } from "node:http";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/** Invented Graph responses; not evidence of a real tenant's consent or server behaviour. */
export const TEAMS_TEST_ACCOUNT = { id: "8f3a5b10-0000-4a00-8a00-000000000001", displayName: "Alan Turing", userPrincipalName: "alan@example.test" };
export const TEAMS_TEST_USER = { id: "8f3a5b10-0000-4a00-8a00-000000000002", displayName: "Joan Clarke", mail: "joan@example.test", department: "Hut 8" };
export const TEAMS_TEST_TEAM = { id: "team-hut8-0001", displayName: "Hut 8", description: "Naval Enigma codebreaking" };
export const TEAMS_TEST_CHANNEL = { id: "19:bombe@thread.tacv2", displayName: "Bombe Analysis", membershipType: "standard" };
export const TEAMS_TEST_CHAT = { id: "19:turing-clarke@thread.v2", topic: null, chatType: "oneOnOne" };
export const TEAMS_TEST_MESSAGE = { id: "1706000000000", body: {contentType: "text", content: "Recheck the fourth rotor wiring before tomorrow."}, from: {user: {id: TEAMS_TEST_ACCOUNT.id, displayName: TEAMS_TEST_ACCOUNT.displayName}}, createdDateTime: "2025-02-01T10:00:00Z", lastModifiedDateTime: "2025-02-01T10:05:00Z", attachments: [], mentions: [], reactions: [], messageType: "message" };
export const TEAMS_TEST_CHAT_MESSAGE = { ...TEAMS_TEST_MESSAGE, id: "1706000060000", body: {contentType: "text", content: "Check the Bombe run."} };
export const TEAMS_TEST_ACCESS_TOKEN = "synthetic-teams-access";
export const TEAMS_CHANNEL_ROUTE = `/v1.0/teams/${TEAMS_TEST_TEAM.id}/channels`;
export const TEAMS_MESSAGES_ROUTE = `${TEAMS_CHANNEL_ROUTE}/${encodeURIComponent(TEAMS_TEST_CHANNEL.id)}/messages`;
export const TEAMS_CHAT_MESSAGES_ROUTE = `/v1.0/chats/${encodeURIComponent(TEAMS_TEST_CHAT.id)}/messages`;
export interface TeamsTestReply { readonly body: unknown; readonly status?: number; readonly headers?: Record<string, string> }
export function teamsTestReply(path: string): TeamsTestReply {
  switch (path) {
    case "/v1.0/me": return {body: TEAMS_TEST_ACCOUNT};
    case "/v1.0/users": return {body: {value: [TEAMS_TEST_USER]}};
    case "/v1.0/me/joinedTeams": return {body: {value: [TEAMS_TEST_TEAM]}};
    case TEAMS_CHANNEL_ROUTE: return {body: {value: [TEAMS_TEST_CHANNEL]}};
    case TEAMS_MESSAGES_ROUTE: return {body: {value: [TEAMS_TEST_MESSAGE]}};
    case "/v1.0/me/chats": return {body: {value: [TEAMS_TEST_CHAT]}};
    case TEAMS_CHAT_MESSAGES_ROUTE: return {body: {value: [TEAMS_TEST_CHAT_MESSAGE]}};
    default: return {status: 404, body: {}};
  }
}
export async function startFakeTeams() {
  const calls: {method: string; url: URL; authorization?: string}[] = [];
  const overrides = new Map<string, TeamsTestReply>();
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    calls.push({method: request.method!, url, authorization: request.headers.authorization});
    const reply = request.headers.authorization !== `Bearer ${TEAMS_TEST_ACCESS_TOKEN}` ? {status: 401, body: {}}
      : overrides.get(url.pathname + url.search) ?? overrides.get(url.pathname) ?? teamsTestReply(url.pathname);
    response.writeHead(reply.status ?? 200, {"content-type": "application/json", ...reply.headers});
    response.end(JSON.stringify(reply.body));
  });
  const {url: origin} = await listenOnEphemeralPort(server, "fake Teams");
  return {origin, calls, reset: () => {overrides.clear();}, reply: (path: string, answer: TeamsTestReply) => {overrides.set(path, answer);},
    close: async () => {server.closeAllConnections(); await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));}};
}
