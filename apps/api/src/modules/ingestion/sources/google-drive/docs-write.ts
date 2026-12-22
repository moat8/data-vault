import { z } from "zod";
import { defineSourceOperation, type SourceWriteOperationContext } from "../../source-operation.js";
import { HttpResponseError, type HttpRequest } from "../../transport.js";
import { docsDocumentSchema } from "./docs-document.generated.js";
import { docsRequestSchema, docsReplySchema } from "./docs-write.generated.js";
import type { DriveEndpoints } from "./drive-api.js";
import { requireDocsAppFile } from "./operations.js";

const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;
const requirements = {any_of: ["documents", "drive.file"].map(name => ({all: [{kind: "oauth_scope" as const, value: scope(name)}]}))};
const documentId = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/);
const revisionId = z.string().min(1).max(2048).refine(value => new TextEncoder().encode(value).length <= 2048);
const writeControl = z.union([z.strictObject({requiredRevisionId: revisionId}), z.strictObject({targetRevisionId: revisionId})]);
const createResultSchema = z.intersection(docsDocumentSchema, z.object({documentId}).catchall(z.json()));
const resultWriteControl = z.object({requiredRevisionId: revisionId.optional(), targetRevisionId: revisionId.optional(), writeMode: z.enum(["WRITE_MODE_UNSPECIFIED", "EDIT", "SUGGEST"]).optional()}).catchall(z.json());
const batchResultSchema = z.object({documentId, replies: z.array(docsReplySchema).max(100).optional(), writeControl: resultWriteControl.optional()}).catchall(z.json());
const googleRefusal = z.object({error: z.object({code: z.number().int(), status: z.string(), message: z.string().max(8192)}).catchall(z.json())}).catchall(z.json());
const permissionUpgrade = {
  family: "documents", description: "Create and change Google Docs", flow: "oauth" as const,
  instructions: "Choose which Google Docs this app may change. App files are offered first: only files created or opened with this Google app. The broader option lets it change any Google Doc your Google account can edit. Your sync selection does not grant access to an app file, and choosing an unavailable file never switches to broader access automatically.",
  profiles: [
    {id: "app-files", description: "Only Docs created or opened with this app", requested_scopes: [scope("drive.file")], requirements: {any_of: [{all: [{kind: "oauth_scope" as const, value: scope("drive.file")}]}]}},
    {id: "documents", description: "All Google Docs this Google account can edit", requested_scopes: [scope("documents")], requirements: {any_of: [{all: [{kind: "oauth_scope" as const, value: scope("documents")}]}]}},
  ],
};

async function writeDocsCommand<R>(context: SourceWriteOperationContext, request: HttpRequest, requiredRevision?: string) {
  try {
    const response = await context.mutate(request, evidence => evidence.status === 200 ? "succeeded" : undefined);
    return {outcome: response.status === 200 ? "succeeded" as const : "unknown" as const, result: response.status === 200 ? response.json<R>() : undefined};
  } catch (error) {
    if (!(error instanceof HttpResponseError)) throw error;
    let body: unknown;
    try {body = error.response.json();} catch {throw error;}
    const parsed = googleRefusal.safeParse(body);
    if (!parsed.success || parsed.data.error.code !== error.response.status) throw error;
    const refusal = parsed.data.error;
    if (refusal.code === 400 && refusal.status === "INVALID_ARGUMENT") {
      // Only explicit revision evidence distinguishes a conflict from other atomic validation refusals.
      const mismatch = requiredRevision !== undefined && (refusal.message === "The required revision ID does not match the latest revision." || refusal.message === `The required revision ID ${requiredRevision} does not match the latest revision.`);
      return {outcome: mismatch ? "conflict" as const : "rejected" as const};
    }
    if ((refusal.code === 401 && refusal.status === "UNAUTHENTICATED") || (refusal.code === 403 && refusal.status === "PERMISSION_DENIED")) return {outcome: "rejected" as const};
    throw error;
  }
}

export function docsWriteOperations(endpoints: DriveEndpoints, docsApiBaseUrl: string) {
  return {
    "documents.create": defineSourceOperation({
      description: "Create a blank Google Doc with the exact title, including an empty title. Provider ACL applies; no parent or existing document ID. Success confirms creation, not Vault publication. Reconcile unknown before another command; same-key replay never reexecutes.",
      effect: "write",
      inputSchema: z.strictObject({body: z.strictObject({title: z.string().max(1024).refine(value => new TextEncoder().encode(value).length <= 1024)})}),
      resultSchema: createResultSchema,
      requirements,
      permissionUpgrade,
      execute: async (input, context) => {
        return writeDocsCommand<z.input<typeof createResultSchema>>(context, {method: "POST", url: `${docsApiBaseUrl}/documents`, headers: {"content-type": "application/json"}, body: JSON.stringify(input.body)});
      },
    }),
    "documents.batchUpdate": defineSourceOperation({
      description: "Atomically apply 1–100 native content, table, style or tab edits to an original Google Doc. requiredRevisionId is a strict provider precondition; targetRevisionId uses Google collaborative rebasing, not Moat8 CAS/merge. Omission uses the latest revision. drive.file alone requires fresh app-file proof. Empty replies are success; unknown requires reconciliation, never automatic resend. No immediate Vault publication.",
      effect: "write",
      inputSchema: z.strictObject({document_id: documentId, body: z.strictObject({requests: z.array(docsRequestSchema).min(1).max(100), writeControl: writeControl.optional()})}),
      resultSchema: batchResultSchema,
      requirements,
      permissionUpgrade,
      execute: async (input, context) => {
        if (!context.grantedScopes?.includes(scope("documents"))) await requireDocsAppFile(endpoints, input.document_id, context);
        return writeDocsCommand<z.input<typeof batchResultSchema>>(context, {method: "POST", url: `${docsApiBaseUrl}/documents/${encodeURIComponent(input.document_id)}:batchUpdate`, headers: {"content-type": "application/json"}, body: JSON.stringify(input.body)}, input.body.writeControl && "requiredRevisionId" in input.body.writeControl ? input.body.writeControl.requiredRevisionId : undefined);
      },
    }),
  };
}
