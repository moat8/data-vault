import { z } from "zod";
import { ApiError } from "../../../../platform/http/api-error.js";
import { defineSourceOperation, type SourceOperationContext } from "../../source-operation.js";
import type { DriveEndpoints } from "./drive-api.js";
import { docsDocumentSchema } from "./docs-document.generated.js";

const readScopes = ["drive.readonly", "documents", "documents.readonly"];
const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;
const inputSchema = z.strictObject({
  document_id: z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/),
  query: z.strictObject({
    includeTabsContent: z.boolean().optional(),
    suggestionsViewMode: z.enum(["DEFAULT_FOR_CURRENT_ACCESS", "SUGGESTIONS_INLINE", "PREVIEW_SUGGESTIONS_ACCEPTED", "PREVIEW_WITHOUT_SUGGESTIONS"]).optional(),
    fields: z.string().max(8192).refine(value => new TextEncoder().encode(value).length <= 8192).optional(),
  }).optional(),
});
const appFileProof = z.object({isAppAuthorized: z.literal(true)}).catchall(z.json());

export async function requireDocsAppFile(endpoints: DriveEndpoints, documentId: string, context: SourceOperationContext): Promise<void> {
  const proof = new URL(`${endpoints.driveApiBaseUrl}/files/${encodeURIComponent(documentId)}`);
  proof.searchParams.set("fields", "isAppAuthorized");
  proof.searchParams.set("supportsAllDrives", "true");
  const response = await context.read({method: "GET", url: proof.href});
  if (!appFileProof.safeParse(response.json()).success) throw new ApiError(403, "provider_permissions_missing", "Document is not authorized for this application");
}

export function googleDriveOperations(endpoints: DriveEndpoints, docsApiBaseUrl: string) {
  return {
    "documents.get": defineSourceOperation({
      description: "Read a native Google Doc, including all tabs by default, outside sync selection. A fields projection may omit content; oversized documents fail without truncation. drive.file alone requires fresh app authorization; missing or unknown rights require owner reauthorization in Connection settings.",
      effect: "read",
      inputSchema,
      resultSchema: docsDocumentSchema,
      requirements: {any_of: [...readScopes, "drive.file"].map(value => ({all: [{kind: "oauth_scope" as const, value: scope(value)}]}))},
      execute: async (input, context) => {
        // Platform freezes the issuing OAuth client and fresh grant before exposing this transport.
        if (!readScopes.some(name => context.grantedScopes?.includes(scope(name)))) {
          await requireDocsAppFile(endpoints, input.document_id, context);
        }
        const url = new URL(`${docsApiBaseUrl}/documents/${encodeURIComponent(input.document_id)}`);
        url.searchParams.set("includeTabsContent", String(input.query?.includeTabsContent ?? true));
        if (input.query?.suggestionsViewMode !== undefined) url.searchParams.set("suggestionsViewMode", input.query.suggestionsViewMode);
        if (input.query?.fields !== undefined) url.searchParams.set("fields", input.query.fields);
        return (await context.read({method: "GET", url: url.href})).json();
      },
    }),
  };
}
