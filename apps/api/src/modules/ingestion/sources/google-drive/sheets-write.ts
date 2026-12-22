import { z } from "zod";
import { defineSourceOperation } from "../../source-operation.js";
import type { DriveEndpoints } from "./drive-api.js";
import { spreadsheetId, range } from "./sheets-read.js";
import { sheetsPermissionUpgrade, sheetsWriteRequirements, writeSheetsCommand } from "./sheets-values.js";
import { spreadsheetJsonSchema } from "./sheets-spreadsheet.generated.js";
import { sheetsCreateJsonSchema, sheetsRequestJsonSchema, sheetsReplyJsonSchema } from "./sheets-write.generated.js";

const spreadsheetSchema = nativeSheetsSchema(spreadsheetJsonSchema);
const spreadsheetResult = z.intersection(spreadsheetSchema, z.object({spreadsheetId}).catchall(z.json()));
const batchResult = z.object({spreadsheetId, replies: z.array(nativeSheetsSchema(sheetsReplyJsonSchema)).max(100).optional(), updatedSpreadsheet: spreadsheetSchema.optional()}).catchall(z.json());

function nativeSheetsSchema(schema: z.core.JSONSchema.JSONSchema) {
  const mapValues = (name: string) => schema.$defs?.[name] ? z.array(z.fromJSONSchema({$ref: `#/$defs/${name}`, $defs: schema.$defs})) : undefined;
  const filter = mapValues("FilterCriteria");
  const pivot = mapValues("PivotFilterCriteria");
  const containers = new Set(["sheets", "filterViews", "basicFilter", "data", "rowData", "values", "pivotTable", "requests", "replies", "updatedSpreadsheet", "addFilterView", "duplicateFilterView", "updateFilterView", "setBasicFilter", "filter", "updateCells", "repeatCell", "appendCells", "rows", "cell"]);
  function validMaps(value: unknown, parent = ""): boolean {
    if (Array.isArray(value)) return value.every(child => validMaps(child, parent));
    if (!value || typeof value !== "object") return true;
    for (const [key, child] of Object.entries(value)) {
      if (key === "criteria" && child && typeof child === "object" && !Array.isArray(child)) {
        const validator = parent === "pivotTable" ? pivot : ["filter", "filterViews", "basicFilter"].includes(parent) ? filter : undefined;
        if (validator && !validator.safeParse(Object.values(child)).success) return false;
      }
      if (containers.has(key) && !validMaps(child, key)) return false;
    }
    return true;
  }
  const parsed = z.fromJSONSchema(schema);
  // Check raw maps and strict keys before intersection merging; Zod records omit __proto__ values.
  return z.intersection(z.unknown().refine(value => validMaps(value) && parsed.safeParse(value).success), parsed);
}

function boundedFieldMasks(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  return Object.entries(value).every(([key, child]) => (key !== "fields" || typeof child !== "string" || new TextEncoder().encode(child).length <= 8192) && boundedFieldMasks(child));
}

export function sheetsWriteOperations(endpoints: DriveEndpoints) {
  return {
    "spreadsheets.create": defineSourceOperation({
      description: "Create a Google Sheets v4 spreadsheet from writable properties, sheets and named ranges. The file ID comes only from Google; no external data sources or caller-chosen output fields. No existing target or app-file preflight is needed. Known creation survives missing results; reconcile unknown before a new command, never resend. No immediate Vault publication.",
      effect: "write",
      inputSchema: z.strictObject({body: nativeSheetsSchema(sheetsCreateJsonSchema)}),
      resultSchema: spreadsheetResult,
      requirements: sheetsWriteRequirements, permissionUpgrade: sheetsPermissionUpgrade,
      execute: async (input, context) => writeSheetsCommand<z.input<typeof spreadsheetResult>>(undefined, endpoints, context, {method: "POST", url: `${endpoints.sheetsApiBaseUrl}/spreadsheets`, headers: {"content-type": "application/json"}, body: JSON.stringify(input.body)}),
    }),
    "spreadsheets.batchUpdate": defineSourceOperation({
      description: "Apply 1–100 native Google Sheets v4 structural, cell and formatting requests atomically. Every request selects one pinned variant; external data-source lifecycle/refresh variants are excluded. Numeric sheetId is a provider tab ID. includeSpreadsheetInResponse, responseRanges and responseIncludeGridData retain native semantics; oversized results fail without truncation. Atomic validation is not revision/CAS protection against collaborator edits. drive.file alone requires fresh app-file proof. Unknown requires reconciliation, never resend; no immediate Vault publication.",
      effect: "write",
      inputSchema: z.strictObject({spreadsheet_id: spreadsheetId, body: z.strictObject({requests: z.array(nativeSheetsSchema(sheetsRequestJsonSchema).refine(boundedFieldMasks)).min(1).max(100), includeSpreadsheetInResponse: z.boolean().optional(), responseRanges: z.array(range).min(1).max(100).optional(), responseIncludeGridData: z.boolean().optional()})}),
      resultSchema: batchResult,
      requirements: sheetsWriteRequirements, permissionUpgrade: sheetsPermissionUpgrade,
      execute: async (input, context) => writeSheetsCommand<z.input<typeof batchResult>>(input.spreadsheet_id, endpoints, context, {method: "POST", url: `${endpoints.sheetsApiBaseUrl}/spreadsheets/${encodeURIComponent(input.spreadsheet_id)}:batchUpdate`, headers: {"content-type": "application/json"}, body: JSON.stringify(input.body)}),
    }),
  };
}
