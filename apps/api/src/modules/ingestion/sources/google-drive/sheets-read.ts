import { z } from "zod";
import { ApiError } from "../../../../platform/http/api-error.js";
import { defineSourceOperation, type SourceOperationContext } from "../../source-operation.js";
import type { DriveEndpoints } from "./drive-api.js";
import { spreadsheetJsonSchema } from "./sheets-spreadsheet.generated.js";

export const spreadsheetId = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/);
export const range = z.string().min(1).max(8192).refine(value => new TextEncoder().encode(value).length <= 8192);
const ranges = z.array(range).min(1).max(100);
const fields = z.string().min(1).max(8192).refine(value => new TextEncoder().encode(value).length <= 8192);
const requirements = {any_of: ["drive.readonly", "spreadsheets", "spreadsheets.readonly", "drive.file"].map(scope => ({all: [{kind: "oauth_scope" as const, value: `https://www.googleapis.com/auth/${scope}`}]}))};
export const dimension = z.enum(["ROWS", "COLUMNS"]);
export const valueRender = z.enum(["FORMATTED_VALUE", "UNFORMATTED_VALUE", "FORMULA"]);
export const dateRender = z.enum(["SERIAL_NUMBER", "FORMATTED_STRING"]);
const renderQuery = z.strictObject({majorDimension: dimension.optional(), valueRenderOption: valueRender.optional(), dateTimeRenderOption: dateRender.optional()});
export const valueResult = z.object({range, majorDimension: dimension.optional(), values: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))).optional()}).catchall(z.json());

function setRenderQuery(url: URL, query: z.infer<typeof renderQuery> = {}) {
  url.searchParams.set("majorDimension", query.majorDimension ?? "ROWS");
  url.searchParams.set("valueRenderOption", query.valueRenderOption ?? "FORMATTED_VALUE");
  url.searchParams.set("dateTimeRenderOption", query.dateTimeRenderOption ?? "SERIAL_NUMBER");
}

async function assertSheetsTarget(id: string, endpoints: DriveEndpoints, context: SourceOperationContext) {
  if (context.grantedScopes?.some(scope => ["drive.readonly", "spreadsheets", "spreadsheets.readonly"].some(name => scope === `https://www.googleapis.com/auth/${name}`))) return;
  const url = new URL(`${endpoints.driveApiBaseUrl}/files/${encodeURIComponent(id)}`);
  url.searchParams.set("fields", "isAppAuthorized");
  url.searchParams.set("supportsAllDrives", "true");
  const file = (await context.read({method: "GET", url: url.toString()})).json();
  if (!z.object({isAppAuthorized: z.literal(true)}).catchall(z.json()).safeParse(file).success) {
    throw new ApiError(403, "forbidden", "Spreadsheet is not authorized for this provider application");
  }
}

export function sheetsReadOperations(endpoints: DriveEndpoints) {
  return {
    "spreadsheets.get": defineSourceOperation({
      description: "Read a Google Sheets v4 spreadsheet outside sync selection. includeGridData defaults false and is ignored by Google when fields is set. Ranges and fields limit the response; oversized reads fail without truncation. No immediate Vault update is promised.",
      effect: "read",
      inputSchema: z.strictObject({spreadsheet_id: spreadsheetId, query: z.strictObject({ranges: ranges.optional(), includeGridData: z.boolean().optional(), fields: fields.optional()}).optional()}),
      resultSchema: z.fromJSONSchema(spreadsheetJsonSchema),
      requirements,
      execute: async (input, context) => {
        await assertSheetsTarget(input.spreadsheet_id, endpoints, context);
        const url = new URL(`${endpoints.sheetsApiBaseUrl}/spreadsheets/${encodeURIComponent(input.spreadsheet_id)}`);
        for (const value of input.query?.ranges ?? []) url.searchParams.append("ranges", value);
        url.searchParams.set("includeGridData", String(input.query?.includeGridData ?? false));
        if (input.query?.fields !== undefined) url.searchParams.set("fields", input.query.fields);
        return (await context.read({method: "GET", url: url.toString()})).json();
      },
    }),
    "spreadsheets.values.get": defineSourceOperation({
      description: "Read one A1/R1C1 range from Google Sheets v4. Defaults: ROWS, FORMATTED_VALUE, SERIAL_NUMBER (ignored for formatted values). Empty and ragged values are preserved; oversized reads fail without truncation. No immediate Vault update is promised.",
      effect: "read",
      inputSchema: z.strictObject({spreadsheet_id: spreadsheetId, range: range.refine(value => value !== "." && value !== ".."), query: renderQuery.optional()}),
      resultSchema: valueResult,
      requirements,
      execute: async (input, context) => {
        await assertSheetsTarget(input.spreadsheet_id, endpoints, context);
        const url = new URL(`${endpoints.sheetsApiBaseUrl}/spreadsheets/${encodeURIComponent(input.spreadsheet_id)}/values/${encodeURIComponent(input.range)}`);
        setRenderQuery(url, input.query);
        return (await context.read({method: "GET", url: url.toString()})).json();
      },
    }),
    "spreadsheets.values.batchGet": defineSourceOperation({
      description: "Read 1–100 Google Sheets v4 A1/R1C1 ranges in request order. Defaults: ROWS, FORMATTED_VALUE, SERIAL_NUMBER (ignored for formatted values). One bounded response, no pagination or truncation; no immediate Vault update is promised.",
      effect: "read",
      inputSchema: z.strictObject({spreadsheet_id: spreadsheetId, query: renderQuery.extend({ranges})}),
      resultSchema: z.object({spreadsheetId, valueRanges: z.array(valueResult).optional()}).catchall(z.json()),
      requirements,
      execute: async (input, context) => {
        await assertSheetsTarget(input.spreadsheet_id, endpoints, context);
        const url = new URL(`${endpoints.sheetsApiBaseUrl}/spreadsheets/${encodeURIComponent(input.spreadsheet_id)}/values:batchGet`);
        for (const value of input.query.ranges) url.searchParams.append("ranges", value);
        setRenderQuery(url, input.query);
        return (await context.read({method: "GET", url: url.toString()})).json();
      },
    }),
  };
}
