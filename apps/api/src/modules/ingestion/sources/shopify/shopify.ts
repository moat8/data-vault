import { shopifyInstructions } from "./instructions.js";
import { CONNECTION_HTTP_BUDGET } from "../../connection-http-origin.js";
import { type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { SHOPIFY_SOURCE_TYPE, shopifyConfigSchema } from "./config.js";
import { ShopifyMissingScopes, classifyShopifyError } from "./errors.js";
import { shopifyExtractor } from "./extractor.js";
import { SHOPIFY_INSTALL } from "./install.js";
import { normalizeShopifyEntity } from "./normalizer.js";
import type { ShopifyRaw } from "./raw.js";
import { ShopifyApi } from "./shopify-api.js";

/**
 * **Shopify, native, BYO**. The merchant builds an app in the Dev Dashboard
 * of their own store and pastes its address, Client ID and Client secret; the platform's `session`
 * AuthKind turns the pair into a 24-hour token by client credentials on that address
 * and renews it the same way. Like Fireflies: a census, one file per object, every order, customer and
 * product the app reads.
 */

export { SHOPIFY_SOURCE_TYPE, shopifyConfigSchema } from "./config.js";

/** What the app's version must grant; checked at connect against `accessScopes` [D5]. */
export const SHOPIFY_REQUIRED_SCOPES = ["read_orders", "read_customers", "read_products"] as const;

/** Shopify's token endpoint, on the store's own address. */
export const SHOPIFY_LOGIN_PATH = "/admin/oauth/access_token";

/** The only addresses a store has an Admin API on: `<name>.myshopify.com` [D4]. */
export const SHOPIFY_ORIGIN_SUFFIX = ".myshopify.com";

export function defineShopifySource(): SourcePlugin<typeof shopifyConfigSchema, ShopifyRaw> {
  return defineSourcePlugin({
    sourceType: SHOPIFY_SOURCE_TYPE,

    /** `accountNameInPaths`: the folder is `<store name at connect>__<store id>` and is never renamed [D4]. */
    display: {
      name: "Shopify",
      blurb: "Your store's orders, customers and products as text files — one file each.",
      accountNameInPaths: true,
      install: SHOPIFY_INSTALL,
    },

    authKind: {
      kind: "session",
      loginEndpoint: SHOPIFY_LOGIN_PATH,
      header: "x-shopify-access-token",
      personSuppliedOrigin: true,
      originHostSuffix: SHOPIFY_ORIGIN_SUFFIX,
      // The app outlives a disconnect; the merchant deletes it there [D7].
      permissionsUrl: "https://dev.shopify.com/dashboard",
      apiHosts: [],
    },

    configSchema: shopifyConfigSchema,
    extractor: shopifyExtractor(),
    instructions: shopifyInstructions,
    normalizer: normalizeShopifyEntity,

    /** A census; presence in a complete one is the deletion permit [D19]. */
    enumeration: { kind: "census" },
    prepare: "byObject",

    errorClassifier: classifyShopifyError,
    /** One lane per store, keyed by the sealed origin's host; numbers to be corrected by the live probe §17.3. */
    budget: {
      [CONNECTION_HTTP_BUDGET]: { quota: "shopify", capacity: 4, refillPerMinute: 60, costPerCall: 1, maxInFlight: 1 },
    },

    /**
     * **The store, its app and its scopes** [D4, D5]: the account is `shop.id`, the credential's owner
     * the app, the Connection named after the store. An app short of a scope is refused by name.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const identity = await new ShopifyApi(session).identity();
      const missing = SHOPIFY_REQUIRED_SCOPES.filter((scope) => !identity.scopes.includes(scope));
      if (missing.length > 0) throw new ShopifyMissingScopes(missing);
      return { account: identity.shopId, credentialOwner: identity.appId, accountName: identity.shopName };
    },

    selection: null,

    /** Every fifteen minutes, flat. */
    minReadInterval: { floorMs: 900_000, passMultiple: 0 },
    longReads: false,
    experimental: false,
  });
}

/** The registered plugin. `SourceCatalog` holds the only `register` call for it. */
export const shopifySource = defineShopifySource();
