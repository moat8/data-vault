import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../../../../platform/http/api-error.js";
import { defineSourceOperation, type SourceWriteOperationContext } from "../../source-operation.js";
import { HttpResponseError } from "../../transport.js";
import type { DriveEndpoints } from "./drive-api.js";
import { driveFileJsonSchema } from "./drive-file.generated.js";
import { fileId, fields, requirements, permissionUpgrade, defaultFields, mimeType, target, preflight, sanitizeFileMetadata } from "./files-read.js";

const name = z.string().max(1024).refine(value => new TextEncoder().encode(value).length <= 1024);
const binaryMime = mimeType.refine(value => !value.toLowerCase().startsWith("application/vnd.google-apps."));
const mediaSchema = z.strictObject({mime_type: binaryMime, data_base64: z.string().max(4 * Math.ceil(5_000_000 / 3)).regex(/^[A-Za-z0-9+/]*={0,2}$/).refine(value => {
  const bytes = Buffer.from(value, "base64");
  return bytes.byteLength <= 5_000_000 && bytes.toString("base64") === value;
})});
const query = z.strictObject({fields: fields.optional()}).optional();
const resultSchema = z.intersection(z.fromJSONSchema(driveFileJsonSchema), z.object({id: fileId}).catchall(z.json()));

async function writeFile(endpoints: DriveEndpoints, context: SourceWriteOperationContext, body: object, media: z.infer<typeof mediaSchema> | undefined, projection: string | undefined, targetFile?: z.infer<typeof target>) {
  const url = new URL(`${endpoints.driveApiBaseUrl}/files${targetFile === undefined ? "" : `/${encodeURIComponent(targetFile.file_id)}`}`);
  let requestBody: string | Uint8Array = JSON.stringify(body);
  let type = "application/json";
  if (media) {
    url.pathname = `/upload${url.pathname}`;
    url.searchParams.set("uploadType", "multipart");
    const boundary = `moat8-${randomUUID()}`;
    type = `multipart/related; boundary=${boundary}`;
    requestBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${requestBody}\r\n--${boundary}\r\nContent-Type: ${media.mime_type}\r\n\r\n`),
      Buffer.from(media.data_base64, "base64"), Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
  }
  url.searchParams.set("fields", projection === undefined ? defaultFields : `id,${projection}`);
  url.searchParams.set("supportsAllDrives", "true");
  try {
    const response = await context.mutate({method: targetFile === undefined ? "POST" : "PATCH", url: url.href, headers: {"content-type": type, ...(targetFile?.resource_key === undefined ? {} : {"X-Goog-Drive-Resource-Keys": `${targetFile.file_id}/${targetFile.resource_key}`})}, body: requestBody}, evidence => evidence.status === 200 ? "succeeded" : undefined);
    return {outcome: response.status === 200 ? "succeeded" as const : "unknown" as const, result: response.status === 200 ? sanitizeFileMetadata(response.json<z.input<typeof resultSchema>>()) : undefined};
  } catch (error) {
    if (!(error instanceof HttpResponseError)) throw error;
    const refusal = z.object({error: z.object({code: z.number().int(), errors: z.array(z.object({reason: z.string()}).catchall(z.json())).min(1)}).catchall(z.json())}).catchall(z.json()).safeParse(error.response.json());
    if (refusal.success && refusal.data.error.code === error.response.status && refusal.data.error.errors.every(({reason}) =>
      (error.response.status === 400 && ["badRequest", "invalid"].includes(reason)) ||
      (error.response.status === 401 && reason === "authError") ||
      (error.response.status === 403 && ["insufficientFilePermissions", "appNotAuthorizedToFile"].includes(reason)) ||
      (error.response.status === 404 && reason === "notFound"))) return {outcome: "rejected" as const};
    throw error;
  }
}

export function driveFilesWriteOperations(endpoints: DriveEndpoints) {
  return {
    "files.update": defineSourceOperation({
      description: "Rename or replace original binary Drive bytes, optionally together in one multipart command (0–5,000,000 bytes). Requires fresh same-app authorization and file edit capabilities. No Workspace conversion, folders, shortcuts, trash, parent move or sharing. Unconditional overwrite can replace concurrent edits; version/modifiedTime are observations, not conditional-update guarantees. Reconcile unknown before a new command; same-key replay never reexecutes. No immediate Vault publication.",
      effect: "write",
      inputSchema: target.extend({body: z.strictObject({name: name.optional(), description: z.string().optional()}).optional(), media: mediaSchema.optional(), query}).refine(input => input.media !== undefined || (input.body !== undefined && Object.keys(input.body).length > 0)),
      resultSchema, requirements, permissionUpgrade,
      execute: async (input, context) => {
        const proof = await preflight(endpoints, input, context);
        if (proof.mimeType.toLowerCase().startsWith("application/vnd.google-apps.") || proof.capabilities.canEdit !== true || (input.body?.name !== undefined && proof.capabilities.canRename !== true) || (input.media !== undefined && proof.capabilities.canModifyContent !== true)) throw new ApiError(403, "forbidden", "File cannot be changed");
        return writeFile(endpoints, context, input.body ?? {}, input.media, input.query?.fields, input);
      },
    }),
    "files.create": defineSourceOperation({
      description: "Create an ordinary binary Drive file with this application, optionally uploading 0–5,000,000 bytes in one multipart command. Without media creates an empty file. At most one app-authorized parent with canAddChildren:true. No folders, shortcuts, Workspace conversion or sharing. Reconcile unknown before another command; same-key replay never reexecutes. No immediate Vault publication.",
      effect: "write",
      inputSchema: z.strictObject({body: z.strictObject({name, mimeType: binaryMime.optional(), description: z.string().optional(), parents: z.array(fileId).max(1).optional()}), media: mediaSchema.optional(), query}).refine(input => input.body.mimeType === undefined || input.media === undefined || input.body.mimeType === input.media.mime_type),
      resultSchema, requirements, permissionUpgrade,
      execute: async (input, context) => {
        if (input.body.parents?.[0] !== undefined) {
          const parent = await preflight(endpoints, {file_id: input.body.parents[0]}, context);
          if (parent.mimeType !== "application/vnd.google-apps.folder" || parent.capabilities.canAddChildren !== true) throw new ApiError(403, "forbidden", "File parent cannot accept new files");
        }
        return writeFile(endpoints, context, {...input.body, mimeType: input.body.mimeType ?? input.media?.mime_type ?? "application/octet-stream"}, input.media, input.query?.fields);
      },
    }),
  };
}
