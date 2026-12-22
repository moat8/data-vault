import { z } from "zod";
import { ApiError } from "../../../../platform/http/api-error.js";
import { defineSourceOperation, type SourceOperationContext } from "../../source-operation.js";
import type { DriveEndpoints } from "./drive-api.js";
import { driveFileJsonSchema } from "./drive-file.generated.js";

const fileId = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/);
const resourceKey = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/);
const fields = z.string().min(1).max(8192).refine(value => new TextEncoder().encode(value).length <= 8192);
const target = z.strictObject({file_id: fileId, resource_key: resourceKey.optional()});
const requirements = {any_of: [{all: [{kind: "oauth_scope" as const, value: "https://www.googleapis.com/auth/drive.file"}]}]};
const permissionUpgrade = {
  family: "drive-files", description: "Read, create, rename and replace binary Drive files", flow: "oauth" as const,
  instructions: "Only files created or opened with this Google application are available. Selecting a file for sync or knowing its ID does not grant access. Creation, renaming and byte replacement are allowed for ordinary binary files. An overwrite can replace concurrent edits; unknown outcomes require reconciliation before another command. Your existing read access for sync is kept; general file search, sharing and Workspace export are not offered.",
  profiles: [{id: "app-files", description: "Files opened or created with this app (drive.file)", requested_scopes: ["https://www.googleapis.com/auth/drive.file"], requirements}],
};
const mimeType = z.string().min(1).max(255).regex(/^[^\s/]+\/[^\s/]+$/).refine(value => value !== "*/*");
const proofSchema = z.object({isAppAuthorized: z.literal(true), mimeType, size: z.string().max(20).regex(/^\d+$/).optional(), capabilities: z.record(z.string(), z.boolean())}).catchall(z.json());
const defaultFields = "id,name,mimeType,size,modifiedTime,version,isAppAuthorized,capabilities";
const downloadBytes = 8 * 1024 * 1024;
const stringMapValues = z.array(z.string());
const labelFieldValues = z.array(z.fromJSONSchema({...driveFileJsonSchema, $ref: "#/$defs/LabelField"}));

function recordValues(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.values(value) : [];
}

function fileRequest(endpoints: DriveEndpoints, input: z.infer<typeof target>, projection?: string) {
  const url = new URL(`${endpoints.driveApiBaseUrl}/files/${encodeURIComponent(input.file_id)}`);
  if (projection !== undefined) url.searchParams.set("fields", projection);
  url.searchParams.set("supportsAllDrives", "true");
  return {method: "GET" as const, url: url.href, ...(input.resource_key === undefined ? {} : {headers: {"X-Goog-Drive-Resource-Keys": `${input.file_id}/${input.resource_key}`}})};
}

async function preflight(endpoints: DriveEndpoints, input: z.infer<typeof target>, context: SourceOperationContext) {
  const response = await context.read(fileRequest(endpoints, input, "isAppAuthorized,mimeType,size,capabilities"));
  const proof = proofSchema.safeParse(response.json());
  if (!proof.success) throw new ApiError(403, "provider_permissions_missing", "File is not authorized for this application");
  return proof.data;
}

export function sanitizeFileMetadata<T extends Record<string, z.infer<ReturnType<typeof z.json>>>>(metadata: T) {
  // Validate without replacing native maps: Zod's reconstructed records omit __proto__ keys.
  z.record(z.string(), z.json()).parse(metadata);
  // Google includes resource keys in these URL fields as well as resourceKey itself.
  for (const key of ["resourceKey", "exportLinks", "webContentLink", "webViewLink", "thumbnailLink"]) delete metadata[key];
  if (metadata.shortcutDetails && typeof metadata.shortcutDetails === "object" && !Array.isArray(metadata.shortcutDetails)) delete metadata.shortcutDetails.targetResourceKey;
  // Record parsers skip __proto__ values; arrays validate every value without rewriting keys.
  for (const key of ["appProperties", "properties"]) stringMapValues.parse(recordValues(metadata[key]));
  const labelInfo = metadata.labelInfo;
  if (labelInfo && typeof labelInfo === "object" && !Array.isArray(labelInfo) && Array.isArray(labelInfo.labels)) {
    for (const label of labelInfo.labels) {
      if (label && typeof label === "object" && !Array.isArray(label)) labelFieldValues.parse(recordValues(label.fields));
    }
  }
  return metadata;
}

export function driveFilesReadOperations(endpoints: DriveEndpoints) {
  return {
    "files.get": defineSourceOperation({
      description: "Read native Drive v3 metadata only after fresh same-app authorization, even with broad readonly permission. The default projection is id,name,mimeType,size,modifiedTime,version,isAppAuthorized,capabilities. Resource keys and access-bearing URL fields are withheld; shortcuts never authorize their targets. No search, sharing or export is offered, and sync selection grants no access.",
      effect: "read",
      inputSchema: target.extend({query: z.strictObject({fields: fields.optional()}).optional()}),
      resultSchema: z.fromJSONSchema(driveFileJsonSchema),
      requirements,
      permissionUpgrade,
      execute: async (input, context) => {
        await preflight(endpoints, input, context);
        const metadata = (await context.read(fileRequest(endpoints, input, input.query?.fields ?? defaultFields))).json<Record<string, z.infer<ReturnType<typeof z.json>>>>();
        return sanitizeFileMetadata(metadata);
      },
    }),
    "files.download": defineSourceOperation({
      description: "Download original binary Drive bytes as canonical padded base64, up to 8 MiB checked against fresh metadata and the actual stream. Requires drive.file, fresh same-app authorization and canDownload:true. Workspace-native files, folders and shortcuts cannot be downloaded or exported; provider URLs and redirects are never followed. No Converter, Normalizer or sync publication is involved.",
      effect: "read",
      inputSchema: target,
      resultSchema: z.strictObject({mime_type: mimeType, byte_length: z.number().int().min(0).max(downloadBytes), data_base64: z.string().max(4 * Math.ceil(downloadBytes / 3)).regex(/^[A-Za-z0-9+/]*={0,2}$/)}).refine(value => {
        const bytes = Buffer.from(value.data_base64, "base64");
        return bytes.byteLength === value.byte_length && bytes.toString("base64") === value.data_base64;
      }),
      requirements,
      permissionUpgrade,
      execute: async (input, context) => {
        const proof = await preflight(endpoints, input, context);
        if (proof.mimeType.startsWith("application/vnd.google-apps.") || proof.capabilities.canDownload !== true || proof.size === undefined) throw new ApiError(403, "forbidden", "File content cannot be downloaded");
        if (BigInt(proof.size) > BigInt(downloadBytes)) throw new ApiError(413, "payload_too_large", "File exceeds the download limit");
        const request = fileRequest(endpoints, input);
        const url = new URL(request.url);
        url.searchParams.set("alt", "media");
        const response = await context.read({...request, url: url.href, maxResponseBytes: downloadBytes});
        if (response.status !== 200 || response.headers["content-range"] !== undefined || response.headers["content-type"]?.toLowerCase().startsWith("application/vnd.google-apps.")) throw new ApiError(503, "provider_unavailable", "File content cannot be downloaded");
        return {mime_type: proof.mimeType, byte_length: response.body.byteLength, data_base64: Buffer.from(response.body).toString("base64")};
      },
    }),
  };
}

export {fileId, target, fields, requirements, permissionUpgrade, mimeType, defaultFields, preflight};
