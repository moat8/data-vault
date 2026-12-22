import { vendoredInstructions } from "./instructions.js";
import { z } from "zod";
import type { Converter } from "../../../platform/converter/index.js";
import type { RequestBudgetDeclarations } from "../request-budget.js";
import type { AuthKind } from "../auth-kind.js";
import { apiHostsOf } from "../auth-kind.js";
import type { DisplayDeclaration, SourcePlugin, SourcePluginSlots } from "../source-plugin.js";
import { APOLLO } from "../sources/apollo/apollo.js";
import { ATTIO } from "../sources/attio/attio.js";
import { CALCOM } from "../sources/calcom/calcom.js";
import { ASANA } from "../sources/asana/asana.js";
import { CLICKUP } from "../sources/clickup/clickup.js";
import { CODA } from "../sources/coda/coda.js";
import { DOCUMENT360 } from "../sources/document360/document360.js";
import { HUBSPOT } from "../sources/hubspot/hubspot.js";
import { INTERCOM } from "../sources/intercom/intercom.js";
import { MONDAY } from "../sources/monday/monday.js";
import { SLAB } from "../sources/slab/slab.js";
import { SLITE } from "../sources/slite/slite.js";
import { STRIPE } from "../sources/stripe/stripe.js";
import { TODOIST } from "../sources/todoist/todoist.js";
import { BOX } from "../sources/box/box.js";
import { ONEDRIVE } from "../sources/onedrive/onedrive.js";
import { WORD } from "../sources/word/word.js";
import { POWERPOINT } from "../sources/powerpoint/powerpoint.js";
import { FRESHDESK } from "../sources/freshdesk/freshdesk.js";
import { ZENDESK } from "../sources/zendesk/zendesk.js";
import { SALESFORCE } from "../sources/salesforce/salesforce.js";
import { ZOHO_CRM } from "../sources/zoho-crm/zoho-crm.js";
import { SERVICENOW } from "../sources/servicenow/servicenow.js";
import { GITHUB } from "../sources/github/github.js";
import { GITLAB } from "../sources/gitlab/gitlab.js";
import { BITBUCKET } from "../sources/bitbucket/bitbucket.js";
import { PIPEDRIVE } from "../sources/pipedrive/pipedrive.js";
import { ONENOTE } from "../sources/onenote/onenote.js";
import { SHAREPOINT } from "../sources/sharepoint/sharepoint.js";
import { vendoredErrorClassifier } from "./vendored-errors.js";
import { vendoredExtractor, type VendoredWorkerPolicy } from "./vendored-extractor.js";
import { type VendoredRaw, type VendoredSourceTable, vendoredNormalizer } from "./vendored-normalizer.js";
import type { VendoredForkLocation } from "./vendored-read.js";

/**
 * **An experimental Source is one row**.
 *
 * The fork already reads each of these providers, so what a Source adds is data plus one identity
 * call: its words, its AuthKind, its budget lane, its cadence, its Normalizer table. Everything else
 * is fixed here, the same for all of them — `experimental: true`, `alwaysFull`, `wholeConnection`,
 * no picker, no long reads, the vendored extractor, Normalizer and classifier.
 */
export interface ExperimentalSourceRow extends VendoredWorkerPolicy {
  /** The catalog key, and the name the worker's `VENDORED_SOURCES` resolves. */
  readonly sourceType: string;
  /** Name, blurb and install guide. The account segment of a vendored path is fixed, so not here. */
  readonly display: Omit<DisplayDeclaration, "accountNameInPaths">;
  /** Every declared header is the Source's own header name. */
  readonly authKind: AuthKind;
  readonly deferredFiles?: true;
  /** The budget lane on every API host; `{capacity: 5, refillPerMinute: 60}` when omitted. */
  /** Explicit quota/cost/subject declarations; mutually exclusive with lane shorthand. */
  readonly budget?: RequestBudgetDeclarations;
  readonly lane?: { readonly capacity: number; readonly refillPerMinute: number };
  /** How often it may be read: every six hours, or daily for a provider with a daily cap. */
  readonly cadence: "6h" | "24h";
  /** The Vendored Normalizer's table; `sourceType` and `corpusSegment` are the row's key. */
  readonly table: Omit<VendoredSourceTable, "sourceType" | "corpusSegment">;
  readonly providerAccount: SourcePluginSlots<ExperimentalConfigSchema, VendoredRaw>["providerAccount"];
  /** Provider-owned settings validated before crossing into the worker. */
  readonly configSchema?: z.ZodObject;
}

/** What a vendored extractor reads of a config: nothing but a pick, and no experimental Source has one. */
type ExperimentalConfigSchema = z.ZodType<{ readonly selection?: readonly string[] }>;

const DEFAULT_LANE = { capacity: 5, refillPerMinute: 60 } as const;
const FLOOR_MS = { "6h": 6 * 60 * 60 * 1000, "24h": 24 * 60 * 60 * 1000 } as const;

/** The whole plugin, from one row and the fork this deployment names. */
export function defineExperimentalSource(row: ExperimentalSourceRow, fork: VendoredForkLocation, converter?: Converter): SourcePlugin<ExperimentalConfigSchema, VendoredRaw> {
  if (row.budget !== undefined && row.lane !== undefined) throw new Error("an experimental row declares budget or lane, never both");
  const table: VendoredSourceTable = { ...row.table, sourceType: row.sourceType, corpusSegment: row.sourceType };
  const lane = row.lane ?? DEFAULT_LANE;
  return {
    sourceType: row.sourceType,
    instructions: vendoredInstructions(table, row.display.name, true, row.deferredFiles === true),
    // A vendored path is rooted at `<source>/<Connection name>__<account>/`.
    display: { ...row.display, accountNameInPaths: true },
    authKind: row.authKind,
    configSchema: row.configSchema ?? z.object({}),
    extractor: vendoredExtractor(table, fork, true, { runtimeSigned: row.runtimeSigned, workerOrigin: row.workerOrigin, deferredFiles: row.deferredFiles }, converter),
    normalizer: vendoredNormalizer(table),
    enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection",
    errorClassifier: vendoredErrorClassifier(row.display.name),
    budget: row.budget ?? Object.fromEntries(
      apiHostsOf(row.authKind).map((host) => [host, { quota: row.sourceType, ...lane, costPerCall: 1 }]),
    ),
    providerAccount: row.providerAccount,
    selection: null,
    minReadInterval: { floorMs: FLOOR_MS[row.cadence], passMultiple: 0 },
    longReads: false,
    experimental: true,
  };
}

/**
 * **Every experimental Source, and the one list of them**. The catalog registers from it in
 * every environment, and the shared test lists and the parameterized suite read it — a Source added
 * here is registered and tested with no second list to remember.
 */
export const EXPERIMENTAL_SOURCES: readonly ExperimentalSourceRow[] = [
  // Fireflies left this list when it was promoted to a native Source.
  TODOIST,
  SLAB,
  SLITE,
  CODA,
  ATTIO,
  DOCUMENT360,
  // Three more API-key experimental Sources, the same shape.
  APOLLO,
  CALCOM,
  STRIPE,
  // OAuth with body client auth.
  ASANA,
  CLICKUP,
  INTERCOM,
  HUBSPOT,
  // OAuth, own client, Basic/PKCE and a rotating refresh token.
  // Airtable and Zoom use their native readers; their experimental safety policy is retained there.
  MONDAY,
  // Microsoft: Teams and Outlook mail/calendar use native readers,
  // retaining their experimental safety policy in their own Source declarations.
  // Remaining cohort: fixture-backed, own credentials; live promotion and file rollout are separate.
  BOX,
  ONEDRIVE,
  WORD,
  POWERPOINT,
  ONENOTE,
  SHAREPOINT,
  FRESHDESK,
  ZENDESK,
  SALESFORCE,
  ZOHO_CRM,
  SERVICENOW,
  GITHUB,
  GITLAB,
  BITBUCKET,
  PIPEDRIVE,
];

/** Every row as a plugin against one fork — what the catalog registers. */
export function experimentalSources(fork: VendoredForkLocation, converter?: Converter): readonly SourcePlugin<ExperimentalConfigSchema, VendoredRaw>[] {
  return EXPERIMENTAL_SOURCES.map((row) => defineExperimentalSource(row, fork, converter));
}
