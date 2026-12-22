import { z } from "zod";
import { ApiError } from "../../../../platform/http/api-error.js";
import { defineSourceOperation, type SourceWriteOperationContext, type SourceMutationResult } from "../../source-operation.js";
import { HttpResponseError, type HttpRequest } from "../../transport.js";
import type { DriveEndpoints } from "./drive-api.js";
import { spreadsheetId, range, dimension, valueRender, dateRender, valueResult } from "./sheets-read.js";

// Sheets v4 values methods, pinned by google-direct-2026-11-03; request variants never expand from live schemas.
const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;
export const sheetsWriteRequirements = {any_of: ["spreadsheets", "drive.file"].map(name => ({all: [{kind: "oauth_scope" as const, value: scope(name)}]}))};
const values = z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])));
const valueBody = z.strictObject({majorDimension: dimension.optional(), values});
const valueInput = z.enum(["RAW", "USER_ENTERED"]);
const writeQuery = z.strictObject({valueInputOption: z.enum(["RAW", "USER_ENTERED"]), includeValuesInResponse: z.boolean().optional(), responseValueRenderOption: valueRender.optional(), responseDateTimeRenderOption: dateRender.optional()});
const count = z.number().int().min(0).max(2147483647);
const updateResult = z.object({spreadsheetId, updatedRange: range.optional(), updatedRows: count.optional(), updatedColumns: count.optional(), updatedCells: count.optional(), updatedData: valueResult.optional()}).catchall(z.json());
const appendResult = z.object({spreadsheetId, tableRange: z.union([range, z.literal("")]).optional(), updates: updateResult.optional()}).catchall(z.json());
const refusal = z.object({error: z.object({code: z.number(), status: z.string()}).catchall(z.json())}).catchall(z.json());
const noEffectStatuses: Readonly<Record<number, string>> = {400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "NOT_FOUND", 429: "RESOURCE_EXHAUSTED"};
export const sheetsPermissionUpgrade = {
  family: "sheets", description: "Create and change Google spreadsheets", flow: "oauth" as const,
  instructions: "Choose app-authorized files first, or explicitly allow accessible spreadsheets. App-file refusal never enables broader access. Existing sync permissions are preserved; successful changes do not immediately update Vault files.",
  profiles: [
    {id: "app-files", description: "Only files authorized for this Google application (drive.file)", requested_scopes: [scope("drive.file")], requirements: {any_of: [{all: [{kind: "oauth_scope" as const, value: scope("drive.file")}]}]}},
    {id: "spreadsheets", description: "All accessible spreadsheets (spreadsheets)", requested_scopes: [scope("spreadsheets")], requirements: {any_of: [{all: [{kind: "oauth_scope" as const, value: scope("spreadsheets")}]}]}},
  ],
};

export async function writeSheetsCommand<R>(id: string | undefined, endpoints: DriveEndpoints, context: SourceWriteOperationContext, request: HttpRequest): Promise<SourceMutationResult<R>> {
  if (id !== undefined && !context.grantedScopes?.includes(scope("spreadsheets"))) {
    const proof = new URL(`${endpoints.driveApiBaseUrl}/files/${encodeURIComponent(id)}`);
    proof.searchParams.set("fields", "isAppAuthorized");
    proof.searchParams.set("supportsAllDrives", "true");
    if (!z.object({isAppAuthorized: z.literal(true)}).catchall(z.json()).safeParse((await context.read({method: "GET", url: proof.href})).json()).success) throw new ApiError(403, "provider_permissions_missing", "Spreadsheet is not authorized for this application");
  }
  try {
    const response = await context.mutate(request, evidence => evidence.status === 200 ? "succeeded" : undefined);
    return response.status === 200 ? {outcome: "succeeded", result: response.json<R>()} : {outcome: "unknown"};
  } catch (error) {
    if (error instanceof HttpResponseError) {
      const body = refusal.safeParse(error.response.json());
      if (body.success && body.data.error.code === error.response.status && noEffectStatuses[error.response.status] === body.data.error.status) return {outcome: "rejected"};
    }
    throw error;
  }
}

export function sheetsValuesOperations(endpoints: DriveEndpoints) {
  return {
    "spreadsheets.values.update": defineSourceOperation({
      description: "Set Google Sheets v4 range values with explicit RAW or USER_ENTERED mode. ROWS is the default; null skips a cell and empty string clears it. No revision/CAS protects concurrent edits. No automatic retry or immediate Vault publication.",
      effect: "write",
      inputSchema: z.strictObject({spreadsheet_id: spreadsheetId, range: range.refine(value => value !== "." && value !== ".."), query: writeQuery, body: valueBody}),
      resultSchema: updateResult,
      requirements: sheetsWriteRequirements, permissionUpgrade: sheetsPermissionUpgrade,
      execute: async (input, context) => {
        const url = new URL(`${endpoints.sheetsApiBaseUrl}/spreadsheets/${encodeURIComponent(input.spreadsheet_id)}/values/${encodeURIComponent(input.range)}`);
        for (const [key, value] of Object.entries(input.query)) url.searchParams.set(key, String(value));
        return writeSheetsCommand<z.input<typeof updateResult>>(input.spreadsheet_id, endpoints, context, {method: "PUT", url: url.href, headers: {"content-type": "application/json"}, body: JSON.stringify({majorDimension: "ROWS", ...input.body})});
      },
    }),
    "spreadsheets.values.batchUpdate": defineSourceOperation({
      description: "Set values in 1–100 native Google Sheets v4 ranges in one values.batchUpdate command. Google applies this method atomically; concurrent collaborator edits remain possible without revision/CAS. Explicit RAW/USER_ENTERED, ROWS default, null skips and empty string clears. No retry or immediate Vault update.",
      effect: "write",
      inputSchema: z.strictObject({spreadsheet_id: spreadsheetId, body: z.strictObject({valueInputOption: valueInput, data: z.array(valueBody.extend({range})).min(1).max(100), includeValuesInResponse: z.boolean().optional(), responseValueRenderOption: valueRender.optional(), responseDateTimeRenderOption: dateRender.optional()})}),
      resultSchema: z.object({spreadsheetId, totalUpdatedRows: count.optional(), totalUpdatedColumns: count.optional(), totalUpdatedCells: count.optional(), totalUpdatedSheets: count.optional(), responses: z.array(updateResult).optional()}).catchall(z.json()),
      requirements: sheetsWriteRequirements, permissionUpgrade: sheetsPermissionUpgrade,
      execute: async (input, context) => writeSheetsCommand(input.spreadsheet_id, endpoints, context, {method: "POST", url: `${endpoints.sheetsApiBaseUrl}/spreadsheets/${encodeURIComponent(input.spreadsheet_id)}/values:batchUpdate`, headers: {"content-type": "application/json"}, body: JSON.stringify({...input.body, data: input.body.data.map(value => ({majorDimension: "ROWS", ...value}))})}),
    }),
    "spreadsheets.values.append": defineSourceOperation({
      description: "Append Google Sheets v4 values after the logical table found within range, not at an exact destination row. Native tableRange/updatedRange are provider evidence. Explicit RAW/USER_ENTERED; ROWS and OVERWRITE defaults. Unknown/timeout append must be reconciled, never retried with a new key. No immediate Vault update.",
      effect: "write",
      inputSchema: z.strictObject({spreadsheet_id: spreadsheetId, range, query: writeQuery.extend({insertDataOption: z.enum(["OVERWRITE", "INSERT_ROWS"]).optional()}), body: valueBody}),
      resultSchema: appendResult,
      requirements: sheetsWriteRequirements, permissionUpgrade: sheetsPermissionUpgrade,
      execute: async (input, context) => {
        const url = new URL(`${endpoints.sheetsApiBaseUrl}/spreadsheets/${encodeURIComponent(input.spreadsheet_id)}/values/${encodeURIComponent(input.range)}:append`);
        for (const [key, value] of Object.entries(input.query)) url.searchParams.set(key, String(value));
        return writeSheetsCommand<z.input<typeof appendResult>>(input.spreadsheet_id, endpoints, context, {method: "POST", url: url.href, headers: {"content-type": "application/json"}, body: JSON.stringify({majorDimension: "ROWS", ...input.body})});
      },
    }),
    "spreadsheets.values.clear": defineSourceOperation({
      description: "Clear only Google Sheets v4 values in a range using an empty native body; cell formatting/validation, sheet and file remain. No revision/CAS or automatic retry. A successful clear does not immediately update Vault files.",
      effect: "write",
      inputSchema: z.strictObject({spreadsheet_id: spreadsheetId, range}),
      resultSchema: z.object({spreadsheetId, clearedRange: range.optional()}).catchall(z.json()),
      requirements: sheetsWriteRequirements, permissionUpgrade: sheetsPermissionUpgrade,
      execute: async (input, context) => writeSheetsCommand(input.spreadsheet_id, endpoints, context, {method: "POST", url: `${endpoints.sheetsApiBaseUrl}/spreadsheets/${encodeURIComponent(input.spreadsheet_id)}/values/${encodeURIComponent(input.range)}:clear`, headers: {"content-type": "application/json"}, body: "{}"}),
    }),
  };
}
