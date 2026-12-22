import { createHash } from "node:crypto";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **Apollo, from its docs, with invented content** [docs.apollo.io/reference: `accounts-search`,
 * `contacts-search`, `emailer-campaigns-search`, `emailer-messages-search`].
 *
 * ⚠ What the docs could not tell us:
 * - **The HTTP status of a refused token.** The fork's own `raise_for_status` reads a plain status
 *   line; `401` is the fixture's assumption.
 * - **Whether any listing pages past one call**, with `pagination.total_pages`; one of each kind
 *   fits the fork's single page of each here.
 *
 * Apollo names nobody for a key — no `/me` — so this Source is identified by the sha-256 of the key
 * itself. `PASTED_KEY` must equal `experimental-sources.test.ts`'s
 * `KEY`: the fingerprint the runtime computes at test time is this fixture's `account`.
 *
 * ⚠ **This fixture plays a master key**, on purpose: sequences and email activity need one
 *, and a non-master key answers those two `403` on their first
 * page — a listing the fork's own `generate_entities` catches and skips internally, which is exactly
 * the "swallowed failure" `failures.py` exists to surface as `forbidden`, over-failing
 * rather than silently missing content. A key without master access is a real, expected read
 * failure, not a smaller corpus — the guide says so instead.
 */

const PASTED_KEY = "exp-pasted-key-0123456789abcdef";
const ACCOUNT_FINGERPRINT = createHash("sha256").update(PASTED_KEY, "utf8").digest("hex");

const ACCOUNT = {
  id: "acc-acme01",
  name: "Acme Corp",
  domain: "acme.example",
  created_at: "2025-08-01T00:00:00.000Z",
  updated_at: "2025-09-01T00:00:00.000Z",
  source: "api",
  source_display_name: "API",
  num_contacts: 1,
  last_activity_date: "2025-09-10T00:00:00.000Z",
  label_ids: [],
};
const CONTACT = {
  id: "cnt-ada",
  first_name: "Ada",
  last_name: "Lovelace",
  name: "Ada Lovelace",
  email: "ada@acme.example",
  title: "VP Engineering",
  organization_name: "Acme Corp",
  account_id: "acc-acme01",
  account: { name: "Acme Corp" },
  created_at: "2025-08-05T00:00:00.000Z",
  updated_at: "2025-09-02T00:00:00.000Z",
  email_status: "verified",
  source_display_name: "API",
  emailer_campaign_ids: [],
};
const SEQUENCE = {
  id: "seq-onboarding",
  name: "Customer Onboarding",
  created_at: "2025-07-01T00:00:00.000Z",
  active: true,
  archived: false,
  num_steps: 3,
  unique_scheduled: 10,
  unique_delivered: 9,
  unique_opened: 6,
  unique_replied: 2,
};
const EMAIL_ACTIVITY = {
  id: "msg-followup",
  subject: "Following up on the renewal",
  status: "delivered",
  from_email: "ada@acme.example",
  from_name: "Ada Lovelace",
  to_email: "buyer@customer.example",
  to_name: "Sam Buyer",
  body_text: "Hi Sam, checking in ahead of the renewal at quarter end.",
  campaign_name: "Customer Onboarding",
  emailer_campaign_id: "seq-onboarding",
  contact_id: "cnt-ada",
  created_at: "2025-09-03T00:00:00.000Z",
  completed_at: "2025-09-03T00:05:00.000Z",
};

function over(includeEmailActivity: boolean): RouteMap {
  return {
    "POST /api/v1/accounts/search": () => ({ body: JSON.stringify({ accounts: [ACCOUNT] }) }),
    "POST /api/v1/contacts/search": () => ({ body: JSON.stringify({ contacts: [CONTACT] }) }),
    "POST /api/v1/emailer_campaigns/search": () => ({ body: JSON.stringify({ emailer_campaigns: [SEQUENCE] }) }),
    "GET /api/v1/emailer_messages/search": () => ({ body: JSON.stringify({ emailer_messages: includeEmailActivity ? [EMAIL_ACTIVITY] : [] }) }),
  };
}

const FILES = [
  // Apollo's title is "Email: <subject> to <recipient>" — the colon is illegal in a path segment
  // and the Exporter's sanitiser turns it into "_" [path-rules.ts].
  { path: `apollo/Apollo 1__${ACCOUNT_FINGERPRINT}/emailactivity/Email_ Following up on the renewal to Sam Buyer__msg-followup.md`, body: "checking in ahead of the renewal" },
  { path: `apollo/Apollo 1__${ACCOUNT_FINGERPRINT}/account/Acme Corp__acc-acme01.md`, body: "acme.example" },
  { path: `apollo/Apollo 1__${ACCOUNT_FINGERPRINT}/contact/Ada Lovelace__cnt-ada.md`, body: "VP Engineering" },
  { path: `apollo/Apollo 1__${ACCOUNT_FINGERPRINT}/sequence/Customer Onboarding__seq-onboarding.md`, body: "Customer Onboarding" },
];

export const APOLLO_FIXTURE: ExperimentalFixture = {
  routes: over(true),
  unauthorized: { status: 401, body: JSON.stringify({ error: "Unauthorized", message: "Invalid API key" }) },
  account: { account: ACCOUNT_FINGERPRINT, credentialOwner: null, accountName: null },
  files: FILES,
  // The email activity, deleted at the provider.
  oneRemoved: { routes: over(false), path: FILES[0]!.path },
};
