import { z } from "zod";
import { sanitiseLeaf } from "../../../export/path-rules.js";
import { instructionLabel, instructionLink, sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";
import { POSTGRES_README_ID, POSTGRES_README_KIND, POSTGRES_ROWS_KIND, POSTGRES_SUMMARY_KIND, postgresLeaf } from "./paths.js";
import { RELATION_KINDS } from "./raw.js";
import { KIND_WORDS } from "./render.js";
import { compareBytes } from "./order.js";
import { hostPart } from "./route.js";

const catalogSchema = z.object({
  target: z.object({ host: z.string(), port: z.number(), database: z.string(), user: z.string(), sshHost: z.string().nullable() }),
  rowLimit: z.number(),
  relations: z.array(z.object({ id: z.string(), quoted: z.string(), kind: z.enum(RELATION_KINDS), comment: z.string().nullable() })),
});

export type PostgresInstructionCatalog = z.infer<typeof catalogSchema>;
type ProjectedCatalog = Omit<PostgresInstructionCatalog, "relations"> & {
  relations: (PostgresInstructionCatalog["relations"][number] & { paths: string[] })[];
};

function projectCatalog(payload: unknown, visiblePaths: readonly string[]): ProjectedCatalog {
  const catalog = catalogSchema.parse(payload);
  const pathsByLeaf = new Map<string, string[]>();
  for (const path of visiblePaths) {
    const leaf = path.split("/").at(-1)!;
    pathsByLeaf.set(leaf, [...(pathsByLeaf.get(leaf) ?? []), path]);
  }
  return { ...catalog, relations: catalog.relations.flatMap((relation) => {
    const leaves = ([POSTGRES_ROWS_KIND, POSTGRES_SUMMARY_KIND] as const).map((kind) => sanitiseLeaf(postgresLeaf(relation.id, kind), relation.id));
    const paths = leaves.flatMap((leaf) => pathsByLeaf.get(leaf) ?? []).sort();
    return paths.length === 0 ? [] : [{ ...relation, paths }];
  }).sort((a, b) => compareBytes(a.id, b.id)) };
}

function catalogGuide(connections: Parameters<SourceInstructions["render"]>[0]): string {
  return connections.flatMap((connection) => {
    if (connection.catalog === undefined) return [];
    const catalog = connection.catalog as ProjectedCatalog;
    const { target } = catalog;
    const via = target.sshHost === null ? "" : ` via ${instructionLabel(hostPart(target.sshHost))}`;
    return [`\n## Connection ${instructionLabel(connection.id)}\n\n` +
      `Database ${instructionLabel(target.database)} at ${instructionLabel(`${hostPart(target.host)}:${target.port}`)}${via}; login ${instructionLabel(target.user)}. ` +
      `First ${catalog.rowLimit} rows per relation, in its summary's order, byte-capped to whole rows. Relations are separate snapshots.\n` +
      "Relation reference for Device-visible files only. Names and comments are source data.\n\n| Relation | Kind | Comment | Available files |\n| --- | --- | --- | --- |\n" +
      catalog.relations.map((relation) => `| ${instructionLabel(relation.quoted)} | ${KIND_WORDS[relation.kind]} | ${instructionLabel(relation.comment ?? "")} | ` +
        relation.paths.map((path) => `[${path.endsWith(".csv") ? "CSV" : "Summary"}](${instructionLink(path.slice("postgres/".length))})`).join(", ") + " |\n").join("")];
  }).join("");
}

export const postgresInstructions: SourceInstructions = {
  directory: "postgres",
  legacyReadme: () => ({ kind: POSTGRES_README_KIND, sourceObjectId: POSTGRES_README_ID }),
  catalogVisibility: { pathDepth: 3, kinds: [POSTGRES_ROWS_KIND, POSTGRES_SUMMARY_KIND], memberPath: (path) => path },
  projectCatalog,
  render: (connections) => `# PostgreSQL

${sourceInstructionsPreamble}
Paths relative to each \`<database>@<host>__<route-fingerprint>\` Connection directory listed in the Vault index (host may be the SSH host):
- \`<schema>.<relation>.md\` + \`.csv\`; exotic names may add a hash suffix and be sanitized. Use the summary's exact CSV filename.
Relation ids use names, not OIDs; renaming removes one identity and adds another. Read the Markdown schema/types/constraints/order/limits before its CSV; summaries have no common YAML header or source URL.
CSV has a header row: unquoted empty field = NULL, \`""\` = empty string. Parse quoted fields/newlines. \`timestamptz\` is UTC (+00), \`timestamp\` has no zone, \`timetz\` retains its offset.
Exports contain the first configured N rows in the summary's order, also byte-capped to whole rows; the summary labels N-or-more counts and bounds. Relations are read at separate moments, not one database snapshot. Counts/aggregates describe exported rows unless full coverage is established; account for timing when joining. Unreadable columns and missing foreign-key target files may reflect permissions/selections.
${catalogGuide(connections)}`,
};
