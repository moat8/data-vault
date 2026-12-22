import { optionalDeviceNameSchema } from "@moat8/contract";
import { z } from "zod";
import { ALL_CONNECTIONS, connectionScopeSchema, type ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import { fileFiltersSchema, type FileFiltersInput } from "../../platform/db/scope/file-filter.js";

/** Shared scope rules; Platform defaults to all, while Dashboard requires an explicit choice. */
export const setupCodeInputSchema = z
  .object({ deviceName: optionalDeviceNameSchema, sources: connectionScopeSchema.default("all"), fileFilters: fileFiltersSchema.optional() })
  .superRefine((body, ctx) => {
    // A filter narrows one of the chosen Sources, so it needs an explicit list to name [D1, D2].
    const keys = Object.keys(body.fileFilters ?? {});
    if (keys.length === 0) return;
    if (body.sources === ALL_CONNECTIONS) {
      ctx.addIssue({ code: "custom", path: ["fileFilters"], message: 'a file filter cannot be combined with "all"' });
      return;
    }
    // A uuid is case-insensitive, so both sides are compared canonical (lower-case). Two keys naming
    // one Connection are refused rather than merged — merging silently drops one of the two filters.
    const sources = new Set(body.sources.map((id) => id.toLowerCase()));
    const seen = new Set<string>();
    for (const key of keys) {
      const canonical = key.toLowerCase();
      if (seen.has(canonical)) {
        ctx.addIssue({ code: "custom", path: ["fileFilters", key], message: "names a Connection already filtered" });
      }
      seen.add(canonical);
      if (!sources.has(canonical)) {
        ctx.addIssue({ code: "custom", path: ["fileFilters", key], message: "not one of this code's Sources" });
      }
    }
  });

export const mintSetupCodeSchema = setupCodeInputSchema.safeExtend({sources: connectionScopeSchema});

/** The validated body with every Connection id lower-cased and `sources` de-duplicated. */
export function canonicalMint(body: z.infer<typeof mintSetupCodeSchema>): { sources: ConnectionScope; fileFilters: FileFiltersInput } {
  return {
    sources:
      body.sources === ALL_CONNECTIONS ? body.sources : [...new Set(body.sources.map((id) => id.toLowerCase()))],
    fileFilters: Object.fromEntries(
      Object.entries(body.fileFilters ?? {}).map(([id, filter]) => [id.toLowerCase(), filter]),
    ),
  };
}
