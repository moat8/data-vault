import { z } from "zod";

/** The catalog key; paths start `postgres/`. */
export const POSTGRES_SOURCE_TYPE = "postgres";

/** One row limit per Connection: 5 000 by default, at most 100 000 (premise 2). */
export const DEFAULT_ROW_LIMIT = 5_000;
export const MAX_ROW_LIMIT = 100_000;

/**
 * **What a read reads, and nothing about the route**.
 *
 * The route, the role, the password and TLS live in the sealed Credential document: a config save runs
 * no probe and no account guard, so a host kept here would re-point the Connection unseen. Wire keys:
 * `row_limit`, `selection` (empty means everything the listing returns, §9.3) and the reserved
 * `node_settings` list. Every field is defaulted, so the database form asks for none of them.
 */
export const postgresConfigSchema = z.object({
  rowLimit: z.number().int().min(1).max(MAX_ROW_LIMIT).default(DEFAULT_ROW_LIMIT),
  selection: z.array(z.string()).default([]),
  nodeSettings: z.array(z.object({ node: z.string(), key: z.string(), value: z.string() })).default([]),
});

export type PostgresConfig = z.infer<typeof postgresConfigSchema>;

/** The per-relation settings a browse node carries: the sort column and its direction (§9.4). */
export const POSTGRES_NODE_SETTING_KEYS = ["order_by", "direction"] as const;
