import { z } from "zod";

/**
 * **The catalog key and the connect form**. One file, because the Extractor
 * stamps the key on every Entity and `shopify.ts` registers it, and neither may import the other.
 */

/** `manifest_files.source_type`, and the key `SourceRegistry` is keyed on. */
export const SHOPIFY_SOURCE_TYPE = "shopify";

/**
 * **Nothing to configure** [D5]. A Connection copies the store's orders, customers and products; the
 * address, the client ID and the secret are sealed beside each other, never kept in config.
 */
export const shopifyConfigSchema = z.object({});

export type ShopifyConfig = z.infer<typeof shopifyConfigSchema>;
