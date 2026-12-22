import { firefliesInstructions } from "./instructions.js";
import type { RequestBudgetDeclarations } from "../../request-budget.js";
import { type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { FIREFLIES_SOURCE_TYPE, firefliesConfigSchema } from "./config.js";
import { FirefliesAccountUnidentifiable, classifyFirefliesError } from "./errors.js";
import { firefliesExtractor } from "./extractor.js";
import { FIREFLIES_ENDPOINTS, FirefliesApi, type FirefliesEndpoints, firefliesHostOf } from "./fireflies-api.js";
import { FIREFLIES_INSTALL } from "./install.js";
import { normalizeFirefliesEntity } from "./normalizer.js";
import type { FirefliesMeetingRaw } from "./raw.js";

/**
 * **Fireflies, native**. It replaces the experimental Vendored Extractor
 * that held this key: same key, same AuthKind, same identity and the same account
 * folder, so a promoted Connection keeps its key and its folder while its files move once.
 *
 * It works as tl;dv does (map premise 8): a pasted key, a census over the listing, one file per
 * meeting. What Fireflies forces apart: a whoami (`user`), GraphQL with every error inside a `200`,
 * and a per-day allowance on its Free and Pro plans, which is why a pass is an hour apart.
 */

export { FIREFLIES_ENDPOINTS } from "./fireflies-api.js";
export { FIREFLIES_SOURCE_TYPE, firefliesConfigSchema } from "./config.js";
export { FirefliesAccountUnidentifiable } from "./errors.js";

/**
 * **One lane on the bare host**: 60 a minute on Business and Enterprise, less 20 % because
 * the key is the person's and shared with their own tools. Boot teeth: `10 ≥ 4 × 1`, `10 × 4 ≤ 48`.
 */
function firefliesBudget(endpoints: FirefliesEndpoints): RequestBudgetDeclarations {
  return {
    [firefliesHostOf(endpoints)]: { quota: "fireflies", capacity: 10, refillPerMinute: 48, costPerCall: 1 },
  };
}

/** The plugin, built against a set of endpoints and a clock — both parameters so tests can move them. */
export function defineFirefliesSource(
  endpoints: FirefliesEndpoints = FIREFLIES_ENDPOINTS,
  now: () => number = Date.now,
): SourcePlugin<typeof firefliesConfigSchema, FirefliesMeetingRaw> {
  const host = firefliesHostOf(endpoints);

  return defineSourcePlugin({
    sourceType: FIREFLIES_SOURCE_TYPE,

    /**
     * Written to the copy rules. `accountNameInPaths`: the folder is `<Connection name>__<user_id>`,
     * the experimental Source's own, so a Fireflies Connection is never renamed.
     */
    display: {
      name: "Fireflies",
      blurb: "Your Fireflies meetings, saved as text files — one file each, with the summary, action items and transcript.",
      accountNameInPaths: true,
      install: FIREFLIES_INSTALL,
    },

    /** A pasted key as `authorization: Bearer` — byte for byte the experimental row's, so a stored key works. */
    authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [host] },

    configSchema: firefliesConfigSchema,
    extractor: firefliesExtractor(endpoints, now),
    instructions: firefliesInstructions,
    normalizer: normalizeFirefliesEntity,

    /** A census that never declines; presence in a complete one is the deletion permit. */
    enumeration: { kind: "census" },
    prepare: "byObject",

    errorClassifier: classifyFirefliesError,
    budget: firefliesBudget(endpoints),

    /**
     * **`user` names the key's owner**: the account is `user_id`, the Connection is named
     * after the person, and there is no principal below the key. Fail closed without a `user_id`.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const user = await new FirefliesApi(session, endpoints).user();
      const account = typeof user.user_id === "string" ? user.user_id.trim() : "";
      if (account === "") throw new FirefliesAccountUnidentifiable();
      const name = [user.name, user.email].find((value): value is string => typeof value === "string" && value.trim() !== "");
      return { account, credentialOwner: null, accountName: name?.trim() ?? null };
    },

    /** Nothing is chosen: every meeting the key lists is read. */
    selection: null,

    /** An hour flat, at most 24 passes a day, and only while a Device pulses. */
    minReadInterval: { floorMs: 3_600_000, passMultiple: 0 },
    longReads: false,
    experimental: false,
  });
}

/** The registered plugin. `SourceCatalog` holds the only `register` call for it. */
export const firefliesSource = defineFirefliesSource();
