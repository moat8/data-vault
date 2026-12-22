import { z } from "zod";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
export const PIPEDRIVE: ExperimentalSourceRow = {
  sourceType: "pipedrive", runtimeSigned: true, configSchema: z.object({}),
  display: { name: "Pipedrive", blurb: "People, organizations, deals, activities, products, leads and notes. Experimental; no live account verification.",
    install: { heading: "Copy your API token", lede: "The token reads your user's company data. The company-wide daily allowance is shared with other users and integrations; an empty read costs eight calls / 92 provider tokens.", app_url: "https://app.pipedrive.com/settings/api",
      steps: [{ text: "Copy your API token from Personal preferences → API and paste it below.", link: null, warning: null, note: null, copyable: null }],
      missing_grants_repair: "Check the user's company access, then reconnect with a token for the same company and user.", credential_label: "API token", credential_hint: "From Personal preferences → API.", read_only_note: "This Source only reads. API tokens are not scoped read-only credentials. Files and attachments are outside this Source." } },
  authKind: { kind: "apiKey", header: "x-api-token", apiHosts: ["api.pipedrive.com"] },
  budget: { "api.pipedrive.com": { quota: "pipedrive", capacity: 5, refillPerMinute: 60, maxInFlight: 1, costPerCall: 1 } }, cadence: "24h",
  table: { kinds: ["person", "organization", "deal", "activity", "product", "lead", "note"], permalinkField: "web_url", safeText: true,
    bodyCandidates: { activity: [{ field: "note", media: "html" }], product: [{ field: "description", media: "plain" }], note: [{ field: "content", media: "html" }] }, fieldMedia: { note: "html", content: "html" } },
  providerAccount: async (session) => {
    const reply = await session.http().send({ method: "GET", url: "https://api.pipedrive.com/v1/users/me" });
    const response = reply.json<{ success?: unknown; data?: { id?: unknown; company_id?: unknown; name?: unknown } }>();
    const user = response.data;
    if (response.success !== true || typeof user?.id !== "number" || !Number.isSafeInteger(user.id) || user.id <= 0 || typeof user.company_id !== "number" || !Number.isSafeInteger(user.company_id) || user.company_id <= 0) throw new Error("Pipedrive returned no company/user identity");
    return { account: `${user.company_id}:${user.id}`, credentialOwner: null, accountName: typeof user.name === "string" ? user.name : null };
  },
};
