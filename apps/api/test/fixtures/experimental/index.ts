import type { ProviderAccount } from "../../../src/modules/ingestion/source-plugin.js";
import type { TokenResponseFields } from "../../../src/modules/ingestion/source-plugin.js";
import type { OAuthBinding } from "../../../src/modules/ingestion/oauth-binding.js";
import type { Converter } from "../../../src/platform/converter/index.js";
import type { ProviderAnswer, RouteMap } from "../../support/fake-vendored-provider.js";
import { APOLLO_FIXTURE } from "./apollo.js";
import { ATTIO_FIXTURE } from "./attio.js";
import { CALCOM_FIXTURE } from "./calcom.js";
import { ASANA_FIXTURE } from "./asana.js";
import { CLICKUP_FIXTURE } from "./clickup.js";
import { CODA_FIXTURE } from "./coda.js";
import { DOCUMENT360_FIXTURE } from "./document360.js";
import { HUBSPOT_FIXTURE } from "./hubspot.js";
import { INTERCOM_FIXTURE } from "./intercom.js";
import { MONDAY_FIXTURE } from "./monday.js";
import { SLAB_FIXTURE } from "./slab.js";
import { SLITE_FIXTURE } from "./slite.js";
import { STRIPE_FIXTURE } from "./stripe.js";
import { TODOIST_FIXTURE } from "./todoist.js";

import { BOX_FIXTURE } from "./box.js";
import { ONEDRIVE_FIXTURE } from "./onedrive.js";
import { WORD_FIXTURE } from "./word.js";
import { POWERPOINT_FIXTURE } from "./powerpoint.js";
import { FRESHDESK_FIXTURE } from "./freshdesk.js";
import { ZENDESK_FIXTURE } from "./zendesk.js";
import { SALESFORCE_FIXTURE } from "./salesforce.js";
import { ZOHO_CRM_FIXTURE } from "./zoho-crm.js";
import { SERVICENOW_FIXTURE } from "./servicenow.js";
import { GITHUB_FIXTURE } from "./github.js";
import { GITLAB_FIXTURE } from "./gitlab.js";
import { BITBUCKET_FIXTURE } from "./bitbucket.js";
import { PIPEDRIVE_FIXTURE } from "./pipedrive.js";

import { ONENOTE_FIXTURE } from "./onenote.js";
import { SHAREPOINT_FIXTURE } from "./sharepoint.js";

/**
 * **One fixture set per experimental Source** [airweave-all-sources spec, Testing Decisions] — built
 * from the provider's docs with invented content, each file headed by what the docs could not tell us.
 * `experimental-sources.test.ts` runs every row of `EXPERIMENTAL_SOURCES` against its set here.
 */
export interface ExperimentalFixture {
  /** Provider-shape checks can inject Converter; actual binary/socket conversion is a separate gate. */
  readonly converter?: Converter;
  readonly empty?: { readonly routes: RouteMap; readonly fileCount: number };
  readonly config?: Record<string, unknown>;
  readonly origin?: string;
  readonly binding?: OAuthBinding;
  readonly tokenFields?: TokenResponseFields;
  /** Provider-issued CDN hops are intentionally unsigned; every other request carries the key. */
  readonly unsignedPaths?: readonly string[];
  /** The provider's whole corpus, served by the one generic fake. */
  readonly routes: RouteMap;
  /** What every request is answered when the key is refused. */
  readonly unauthorized: ProviderAnswer;
  /**
   * How many requests a refused key costs before the read ends — 1 unless the fork's own retry
   * re-sends a 401 (calcom). Bounded either way; the suite's claim is "no loop", not "one".
   */
  readonly refusedRequests?: number;
  /** What the identity call resolves to. */
  readonly account: ProviderAccount;
  /** Every file a full read lands (Connection named `<Name> 1`), and a phrase of its body text. */
  readonly files: readonly { readonly path: string; readonly body: string }[];
  /** The same corpus with one item deleted at the provider, and the path of that item's file. */
  readonly oneRemoved: { readonly routes: RouteMap; readonly path: string };
}

export const EXPERIMENTAL_FIXTURES: Readonly<Record<string, ExperimentalFixture>> = {
  todoist: TODOIST_FIXTURE,
  slab: SLAB_FIXTURE,
  slite: SLITE_FIXTURE,
  coda: CODA_FIXTURE,
  attio: ATTIO_FIXTURE,
  document360: DOCUMENT360_FIXTURE,
  apollo: APOLLO_FIXTURE,
  calcom: CALCOM_FIXTURE,
  stripe: STRIPE_FIXTURE,
  asana: ASANA_FIXTURE,
  clickup: CLICKUP_FIXTURE,
  intercom: INTERCOM_FIXTURE,
  hubspot: HUBSPOT_FIXTURE,
  monday: MONDAY_FIXTURE,
  box: BOX_FIXTURE,
  onedrive: ONEDRIVE_FIXTURE,
  word: WORD_FIXTURE,
  powerpoint: POWERPOINT_FIXTURE,
  freshdesk: FRESHDESK_FIXTURE,
  zendesk: ZENDESK_FIXTURE,
  salesforce: SALESFORCE_FIXTURE,
  zoho_crm: ZOHO_CRM_FIXTURE,
  servicenow: SERVICENOW_FIXTURE,
  github: GITHUB_FIXTURE,
  gitlab: GITLAB_FIXTURE,
  bitbucket: BITBUCKET_FIXTURE,
  pipedrive: PIPEDRIVE_FIXTURE,
  onenote: ONENOTE_FIXTURE,
  sharepoint: SHAREPOINT_FIXTURE,
};
