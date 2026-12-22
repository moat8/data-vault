import { z } from "zod";
import { defineSourcePlugin } from "../../source-plugin.js";
import { AIRTABLE } from "./airtable.js";
import { AIRTABLE_API_ORIGIN, AirtableApi } from "./airtable-api.js";
import { classifyAirtableError } from "./errors.js";
import { airtableExtractor } from "./extractor.js";
import { normalizeAirtableEntity } from "./normalizer.js";

/** Native reader, same OAuth/account/cadence. Verification status does not change by rewriting code. */
export function defineAirtableSource(origin = AIRTABLE_API_ORIGIN) {
  if (AIRTABLE.authKind.kind !== "oauth2-refresh") throw new Error("Airtable requires its existing OAuth flow");
  return defineSourcePlugin({
    sourceType: AIRTABLE.sourceType,
    display: { ...AIRTABLE.display, accountNameInPaths: true },
    authKind: { ...AIRTABLE.authKind, apiHosts: [new URL(origin).host] },
    configSchema: z.object({}), extractor: airtableExtractor(origin), normalizer: normalizeAirtableEntity,
    enumeration: { kind: "alwaysFull" }, prepare: "wholeConnection", errorClassifier: classifyAirtableError,
    budget: { [new URL(origin).host]: { quota: "airtable", capacity: 5, refillPerMinute: 60, costPerCall: 1 } },
    providerAccount: async (session) => {
      const user = await new AirtableApi(session, origin).user();
      return { account: user.id, credentialOwner: null, accountName: user.email?.trim() || null };
    },
    selection: null, minReadInterval: { floorMs: 6 * 60 * 60 * 1000, passMultiple: 0 },
    longReads: false, experimental: true,
  });
}

export const airtableSource = defineAirtableSource();
