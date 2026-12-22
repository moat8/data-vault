/** Invented provider corpus; no live-account claim. */
import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import { captureOAuthBinding } from "../../../src/modules/ingestion/oauth-binding.js";
import { ZENDESK } from "../../../src/modules/ingestion/sources/zendesk/zendesk.js";
export const ORIGIN = "https://moat8-fixture.zendesk.com";
function over(include: boolean): RouteMap {
  return {
    "GET /api/v2/users/me.json": { body: "{\"user\": {\"id\": 17, \"role\": \"agent\"}}" },
    "GET /api/v2/organizations.json": { body: "{\"organizations\": [{\"id\": 1, \"name\": \"Organization\", \"details\": \"Organization prose\"}], \"meta\": {\"has_more\": false}}" },
    "GET /api/v2/users.json": { body: "{\"users\": [{\"id\": 2, \"name\": \"User\", \"email\": \"invented@example.invalid\", \"details\": \"User prose\"}], \"meta\": {\"has_more\": false}}" },
    "GET /api/v2/tickets.json": { body: "{\"tickets\": [{\"id\": 3, \"subject\": \"Ticket\", \"status\": \"open\", \"description\": \"Ticket prose\"}], \"meta\": {\"has_more\": false}}" },
    "GET /api/v2/tickets/3/comments.json": { body: "{\"comments\": [{\"id\": 4, \"body\": \"Comment prose\", \"html_body\": \"<script>sidecar</script>\", \"author_id\": 2, \"attachments\": [{\"id\": 8, \"content_url\": \"https://attacker.invalid/attachment\"}]}], \"users\": [{\"id\": 2, \"name\": \"User\"}], \"meta\": {\"has_more\": false}}" }
  };
}
export const ZENDESK_FIXTURE: ExperimentalFixture = {
  ...{
    origin: "https://moat8-fixture.zendesk.com",
    config: { exclude_closed_tickets: false },
    tokenFields: {},
    unauthorized: {
      status: 401,
      body: "{\"error\":\"invalid_token\"}"
    },
    account: {
      account: "https://moat8-fixture.zendesk.com",
      credentialOwner: "17",
      accountName: "moat8-fixture.zendesk.com"
    },
    files: [
      {
        path: "zendesk/Zendesk 1__https___moat8-fixture.zendesk.com/organization/Organization__1.md",
        body: "Organization prose"
      },
      {
        path: "zendesk/Zendesk 1__https___moat8-fixture.zendesk.com/user/User__2.md",
        body: "User prose"
      },
      {
        path: "zendesk/Zendesk 1__https___moat8-fixture.zendesk.com/ticket/Ticket__3.md",
        body: "Ticket prose"
      },
      {
        path: "zendesk/Zendesk 1__https___moat8-fixture.zendesk.com/comment/Comment prose__3_4.md",
        body: "Comment prose"
      }
    ],
    empty: {
      routes: {
        "GET /api/v2/organizations.json": { body: "{\"organizations\": [], \"meta\": {\"has_more\": false}}" },
        "GET /api/v2/users.json": { body: "{\"users\": [], \"meta\": {\"has_more\": false}}" },
        "GET /api/v2/tickets.json": { body: "{\"tickets\": [], \"meta\": {\"has_more\": false}}" },
        "GET /api/v2/users/me.json": { body: "{\"user\": {\"id\": 17, \"role\": \"agent\"}}" }
      },
      fileCount: 0
    }
  },
  routes: over(true),
  oneRemoved: {
    routes: {
      "GET /api/v2/users/me.json": { body: "{\"user\": {\"id\": 17, \"role\": \"agent\"}}" },
      "GET /api/v2/organizations.json": { body: "{\"organizations\":[],\"meta\":{\"has_more\":false}}" },
      "GET /api/v2/users.json": { body: "{\"users\": [{\"id\": 2, \"name\": \"User\", \"email\": \"invented@example.invalid\", \"details\": \"User prose\"}], \"meta\": {\"has_more\": false}}" },
      "GET /api/v2/tickets.json": { body: "{\"tickets\": [{\"id\": 3, \"subject\": \"Ticket\", \"status\": \"open\", \"description\": \"Ticket prose\"}], \"meta\": {\"has_more\": false}}" },
      "GET /api/v2/tickets/3/comments.json": { body: "{\"comments\": [{\"id\": 4, \"body\": \"Comment prose\", \"html_body\": \"<script>sidecar</script>\", \"author_id\": 2, \"attachments\": [{\"id\": 8, \"content_url\": \"https://attacker.invalid/attachment\"}]}], \"users\": [{\"id\": 2, \"name\": \"User\"}], \"meta\": {\"has_more\": false}}" }
    },
    path: "zendesk/Zendesk 1__https___moat8-fixture.zendesk.com/organization/Organization__1.md"
  },
  binding: captureOAuthBinding(ZENDESK.authKind as Extract<typeof ZENDESK.authKind, {
    kind: "oauth2-refresh";
  }>, {
    origin: ORIGIN,
    config: { exclude_closed_tickets: false }
  })
};
