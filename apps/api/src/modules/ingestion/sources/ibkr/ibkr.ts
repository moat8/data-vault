import type { RequestBudgetDeclarations } from "../../request-budget.js";
import { type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import { IBKR_SOURCE_TYPE, ibkrConfigSchema } from "./config.js";
import { IbkrQueryUnfit, classifyIbkrError } from "./errors.js";
import { ibkrExtractor } from "./extractor.js";
import { IBKR_FLEX_ENDPOINTS, IbkrFlexApi, IbkrFlexError, type IbkrFlexEndpoints, type IbkrPause, ibkrHostOf } from "./flex-api.js";
import { IBKR_INSTALL } from "./install.js";
import { ibkrInstructions } from "./instructions.js";
import { normalizeIbkrEntity } from "./normalizer.js";
import { checkIbkrQuery, IbkrStatementNotXml, type IbkrStatement } from "./statement.js";
import type { IbkrRaw } from "./raw.js";

export { IBKR_FLEX_ENDPOINTS } from "./flex-api.js";
export { IBKR_SOURCE_TYPE, ibkrConfigSchema } from "./config.js";

/** Not more often than this: IBKR updates an Activity statement once a day, after the close. */
const IBKR_READ_FLOOR_MS = 12 * 60 * 60 * 1000;

/** One request a second and ten a minute per token, `SendRequest` and `GetStatement` alike. */
function ibkrBudget(endpoints: IbkrFlexEndpoints): RequestBudgetDeclarations {
  return { [ibkrHostOf(endpoints)]: { quota: "ibkr-flex", capacity: 1, refillPerMinute: 10, costPerCall: 1, maxInFlight: 1 } };
}

/** What IBKR says of a Query it cannot use, on the probe; a read of the same codes is `needsReconnect`. */
const UNFIT_QUERY_CODES: Readonly<Record<number, string>> = {
  1010: "Flex Query ID: the Query is a legacy one",
  1014: "Flex Query ID: the Query is not valid",
  1016: "Flex Query ID: the Query belongs to another account",
};

/** The probe's window: a Query IBKR refuses or a format that is not XML is the Query's fault, not the token's. */
async function probeStatement(api: IbkrFlexApi, queryId: string): Promise<IbkrStatement> {
  try {
    return await api.statement(queryId, { period: 1 });
  } catch (error) {
    if (error instanceof IbkrStatementNotXml) throw new IbkrQueryUnfit(["Format: XML is not selected"]);
    const unfit = error instanceof IbkrFlexError ? UNFIT_QUERY_CODES[error.code] : undefined;
    if (unfit) throw new IbkrQueryUnfit([unfit]);
    throw error;
  }
}

/**
 * **Interactive Brokers through the Flex Web Service**.
 * The declaration is the scaffold's and block B owns it; the slots' values are the plan's decisions.
 */
export function defineIbkrSource(
  endpoints: IbkrFlexEndpoints = IBKR_FLEX_ENDPOINTS,
  now: () => number = Date.now,
  pause?: IbkrPause,
): SourcePlugin<typeof ibkrConfigSchema, IbkrRaw> {
  return defineSourcePlugin({
    sourceType: IBKR_SOURCE_TYPE,

    /**
     * Written to the copy rules. `accountNameInPaths`: the folder is `<Connection name>__<accountId>`;
     * `accountReadable`: the account number is the one Client Portal shows its owner.
     */
    display: {
      name: "Interactive Brokers",
      blurb:
        "Your Interactive Brokers statements as text files — open positions, and one file a month with trades, " +
        "dividends and cash movements.",
      accountNameInPaths: true,
      accountReadable: true,
      repairNote:
        "Fix the cause in Interactive Brokers and paste the Flex token again: the query in Client Portal (its " +
        "sections, fields and levels, for the same account), the Query ID in this account's settings, or a block " +
        "after failed attempts — wait for it to lift. The old token works if it is still valid.",
      install: IBKR_INSTALL,
    },
    instructions: ibkrInstructions,

    /** The Flex token travels as `t`, written by the signer — the plugin never holds it. */
    authKind: { kind: "apiKey", queryParameter: "t", apiHosts: [ibkrHostOf(endpoints)] },

    configSchema: ibkrConfigSchema,
    extractor: ibkrExtractor(endpoints, now, pause),
    normalizer: normalizeIbkrEntity,
    /** One statement holds everything its window has: the listing is the content [plan, Architecture]. */
    enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection",
    errorClassifier: classifyIbkrError,
    budget: ibkrBudget(endpoints),

    providerAccount: async (session, _tokenFields, config): Promise<ProviderAccount> => {
      if (!config) throw new IbkrQueryUnfit(["Flex Query ID"]);
      const statement = await probeStatement(new IbkrFlexApi(session, endpoints, now, pause), ibkrConfigSchema.parse(config).queryId);
      const missing = checkIbkrQuery(statement);
      if (missing.length > 0) throw new IbkrQueryUnfit(missing);
      return { account: statement.accountId, credentialOwner: null, accountName: statement.accountAlias };
    },

    selection: null,
    minReadInterval: { floorMs: IBKR_READ_FLOOR_MS, passMultiple: 0 },
    longReads: false,
    /** Native is not verified: no live pass yet, so its own lane, the off switch and no deletions. */
    experimental: true,
  });
}

export const ibkrSource = defineIbkrSource();
