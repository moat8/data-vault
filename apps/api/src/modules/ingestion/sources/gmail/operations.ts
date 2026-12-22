import { z } from "zod";
import { defineSourceOperation } from "../../source-operation.js";
import type { GmailEndpoints } from "./gmail-api.js";

const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const MAX_MIME_BYTES = 8 * 1024 * 1024;
const id = z.string().min(1).max(2048).refine(value => Buffer.byteLength(value) <= 2048);
const raw = z.string().min(2).max(Math.ceil(MAX_MIME_BYTES * 4 / 3)).regex(/^[A-Za-z0-9_-]+$/).refine(value => {
  const bytes = Buffer.from(value, "base64url");
  return bytes.length >= 1 && bytes.length <= MAX_MIME_BYTES && bytes.toString("base64url") === value;
}, "Expected canonical unpadded base64url MIME of 1..8388608 decoded bytes").describe("Canonical unpadded base64url of the complete caller-composed MIME, including attachments and reply headers; 1..8388608 decoded bytes.");
const inputSchema = z.strictObject({body: z.strictObject({raw, threadId: id.optional()})});

// Gmail v1 Message/MessagePart, pinned to the official REST resource reference checked 2026-11-05.
const part: z.ZodType = z.object({
  partId: z.string().optional(), mimeType: z.string().optional(), filename: z.string().optional(),
  headers: z.array(z.object({name: z.string().optional(), value: z.string().optional()}).catchall(z.json())).optional(),
  body: z.object({attachmentId: z.string().optional(), size: z.int().nonnegative().optional(), data: z.string().optional()}).catchall(z.json()).optional(),
  parts: z.array(z.lazy(() => part)).optional(),
}).catchall(z.json());
const resultSchema = z.object({
  id, threadId: id, labelIds: z.array(z.string()).optional(), snippet: z.string().optional(),
  historyId: z.string().optional(), internalDate: z.string().optional(), payload: part.optional(),
  sizeEstimate: z.int().nonnegative().optional(), raw: z.string().optional(),
  classificationLabelValues: z.array(z.object({labelId: z.string(), fields: z.array(z.object({fieldId: z.string(), selection: z.string().optional()}).catchall(z.json())).optional()}).catchall(z.json())).optional(),
}).catchall(z.json());
const requirements = {any_of: [{all: [{kind: "oauth_scope" as const, value: SEND_SCOPE}]}]};

export function gmailOperations(endpoints: GmailEndpoints) {
  return {
    "messages.send": defineSourceOperation({
      description: "Send caller-composed MIME (including attachments/reply headers) as users/me of this Gmail Connection; Gmail controls From/send-as. HTTP200 confirms Gmail accepted the send, not delivery or reading. Message-ID and threadId are not deduplication keys. After unknown reconcile with Gmail before a new key; replay/status retain no content or native IDs, and deduplication expires after 30 days. No automatic resend, MIME composer, external attachment fetch or Vault publication.",
      effect: "write", inputSchema, resultSchema, requirements,
      permissionUpgrade: {family: "gmail-send", description: "Send email, replies and attachments through this Gmail Connection", flow: "oauth", instructions: "Gmail confirms accepted sending, not delivery or reading. Sending cannot be undone here. After an unknown outcome, the application must reconcile Gmail before a new send; Message-ID and threadId do not prevent duplicates.", profiles: [{id: "send", description: "Allow Gmail sending (gmail.send); keep existing reading permissions", requested_scopes: [SEND_SCOPE], requirements}]},
      execute: async (input, context) => {
        const response = await context.mutate({method: "POST", url: `${endpoints.gmailApiBaseUrl}/users/me/messages/send`, headers: {"content-type": "application/json"}, body: JSON.stringify(input.body)}, evidence => evidence.status === 200 ? "succeeded" : undefined);
        return response.status === 200 ? {outcome: "succeeded" as const, result: response.json<z.input<typeof resultSchema>>()} : {outcome: "unknown" as const};
      },
    }),
  };
}
