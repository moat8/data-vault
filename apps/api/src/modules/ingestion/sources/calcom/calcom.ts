import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **Cal.com**.
 *
 * A pasted API key, sent as `authorization: Bearer` — the header and scheme the fork's own
 * `CalSource._get` writes. The fork's own `cal-api-version` headers, set per call, pass through
 * unmolested: the runtime overrides only `authorization`. `CalComConfig.host` defaults to `https://api.cal.com` and this Source's `configSchema` sends
 * no config at all, so the host is always the default — **pinned**, never a self-hosted instance,
 * which is what keeps Cal.com in tier A rather than tier B.
 *
 * ⚠ **Its entities' class names are `Cal…`, not `Calcom…`**, so the generic Normalizer's prefix
 * strip (`vendoredKind`, matched against `sourceType`) does not fire: the kinds that land are the
 * class names lowercased whole — `calbooking`, `caleventtype`, `calschedule` — not `booking`,
 * `eventtype`, `schedule`. This is the shared table's own rule working as declared, not a Source
 * bug, and the table below names the kinds it actually produces rather than the shorter ones the
 * research doc's prose uses.
 */
export const CALCOM_SOURCE_TYPE = "calcom";
export const CALCOM_API_HOST = "api.cal.com";
export const CALCOM_ME_URL = `https://${CALCOM_API_HOST}/v2/me`;

/** Cal.com's `/v2/me` answered no `id` — a key cannot be scoped to no user. */
export class CalcomAccountUnidentifiable extends Error {
  constructor() {
    super("Cal.com's /v2/me returned no id — a Connection cannot be identified");
    this.name = "CalcomAccountUnidentifiable";
  }
}

export const CALCOM: ExperimentalSourceRow = {
  sourceType: CALCOM_SOURCE_TYPE,
  display: {
    name: "Cal.com",
    blurb: "Your Cal.com bookings, event types and schedules, saved as files.",
    install: {
      heading: "Get your API key",
      lede: "Cal.com issues API keys from your account's security settings.",
      app_url: "https://app.cal.com/settings/developer/api-keys",
      steps: [
        {
          text: "Open **Settings → Developer → API keys** and choose **Add**.",
          link: "API keys",
          warning: null,
          note: { text: "Set it to **Never expires**, or it stops reading on its own schedule.", copyable: null },
          copyable: null,
        },
        { text: "Copy the key and paste it below.", link: null, warning: null, note: null, copyable: null },
      ],
      missing_grants_repair: "A Cal.com key carries no permissions to grant. If Cal.com refuses it, create a new one.",
      credential_label: "API key",
      credential_hint: "From Settings → Developer → API keys.",
      read_only_note: "Only reads. Nothing in Cal.com is changed.",
    },
  },
  authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [CALCOM_API_HOST] },
  cadence: "6h",
  // A booking's prose is its own `description`; an event type and a schedule are records.
  table: { kinds: ["calbooking", "caleventtype", "calschedule"], permalinkField: "web_url", bodyFields: { calbooking: "description" } },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({
      method: "GET",
      url: CALCOM_ME_URL,
      headers: { accept: "application/json" },
    });
    const me = response.json<{ data?: { id?: unknown; username?: unknown; email?: unknown } }>().data;
    const id = typeof me?.id === "number" || typeof me?.id === "string" ? String(me.id).trim() : "";
    if (id === "") throw new CalcomAccountUnidentifiable();
    const name = [me?.username, me?.email].find((value): value is string => typeof value === "string" && value.trim() !== "");
    return { account: id, credentialOwner: null, accountName: name?.trim() ?? null };
  },
};
