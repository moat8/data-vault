import { z } from "zod";

/**
 * **The catalog key and the connect form**. One file, because the Extractor stamps the key
 * on every Entity and `ibkr.ts` registers it, and neither may import the other.
 */

/** `manifest_files.source_type`, and the key `SourceRegistry` is keyed on. */
export const IBKR_SOURCE_TYPE = "ibkr";

/**
 * **The Flex Query the Connection reads**. Not a secret — the Flex token is the pasted
 * credential — so it lives in `config`: the generated form draws it at connect and in settings, and a
 * changed one is allowed because every read checks the statement is still this Connection's account.
 */
export const ibkrConfigSchema = z.object({
  queryId: z
    .string()
    .regex(/^\d{1,20}$/)
    .meta({ title: "Flex Query ID" })
    .describe("Under the Info icon of your Activity Flex Query in Client Portal. A query for this one account."),
});

export type IbkrConfig = z.infer<typeof ibkrConfigSchema>;
