import { z } from "zod";
import { isoTimestamp } from "./dashboard-primitives.js";

/**
 * **Support requests — the help panel's second tab**. Served under `ASSISTANT_PATH` by the assistant service, which proxies Jira Service Management;
 * `apps/api` does not answer these. The service is Python and imports nothing from here, so, like the
 * Device API, agreement with it is proved by tests against real bodies, not by a shared import.
 */

export const supportRequestStateSchema = z.enum(["open", "awaiting_you", "resolved"]);
export type SupportRequestState = z.infer<typeof supportRequestStateSchema>;

export const supportRequestTypeSchema = z.enum(["problem", "question", "account_data"]);
export type SupportRequestType = z.infer<typeof supportRequestTypeSchema>;

/**
 * A run of text in an agent's answer. `href` is whatever the service kept after its own allowlist
 * (`http:`, `https:`, `mailto:`); the SPA checks it again before it becomes a link. A hard break is
 * a `\n` inside `text` — the container is `pre-wrap`.
 */
export const supportInlineSchema = z.object({
  text: z.string(),
  marks: z.array(z.enum(["strong", "em", "code"])).optional(),
  href: z.string().optional(),
});
export type SupportInline = z.infer<typeof supportInlineSchema>;

/**
 * A message body: the service's allowlisted projection of Jira's ADF. Two block kinds; anything else
 * Jira sends arrives already flattened into a paragraph's text. Never HTML.
 */
export type SupportBlock =
  | { readonly type: "paragraph"; readonly content: readonly SupportInline[] }
  | { readonly type: "list"; readonly ordered: boolean; readonly items: readonly (readonly SupportBlock[])[] };

export const supportBlockSchema: z.ZodType<SupportBlock> = z.lazy(() =>
  z.union([
    z.object({ type: z.literal("paragraph"), content: z.array(supportInlineSchema) }),
    z.object({ type: z.literal("list"), ordered: z.boolean(), items: z.array(z.array(supportBlockSchema)) }),
  ]),
);

const supportRequestFields = {
  /** A Jira key, `SUP-12`. Shown, and interpolated into the request's path. */
  key: z.string().regex(/^[A-Z][A-Z0-9]*-\d+$/),
  type: supportRequestTypeSchema,
  summary: z.string(),
  state: supportRequestStateSchema,
  created_at: isoTimestamp,
  updated_at: isoTimestamp,
};

/** `GET …/support/requests` — the caller's own requests, newest activity first. */
export const supportRequestsResponseSchema = z.object({
  requests: z.array(z.object(supportRequestFields)),
});
export type SupportRequestsResponseWire = z.infer<typeof supportRequestsResponseSchema>;

export const supportMessageSchema = z.object({
  from: z.enum(["you", "support"]),
  /** The agent's name. Absent on the person's own messages. */
  author_name: z.string().optional(),
  at: isoTimestamp,
  body: z.array(supportBlockSchema),
});
export type SupportMessageWire = z.infer<typeof supportMessageSchema>;

/** `GET …/support/requests/:key` — one request and its public conversation, oldest first. */
export const supportRequestResponseSchema = z.object({
  ...supportRequestFields,
  messages: z.array(supportMessageSchema),
});
export type SupportRequestResponseWire = z.infer<typeof supportRequestResponseSchema>;

/** A request's subject, and any message in it — the form's `maxLength`s and the service's limits. */
export const MAX_SUPPORT_SUMMARY_LENGTH = 200;
export const MAX_SUPPORT_MESSAGE_LENGTH = 10_000;

/** `POST …/support/requests`. */
export const openSupportRequestSchema = z.object({
  type: supportRequestTypeSchema,
  summary: z.string().min(1).max(MAX_SUPPORT_SUMMARY_LENGTH),
  message: z.string().min(1).max(MAX_SUPPORT_MESSAGE_LENGTH),
  context: z.object({ page: z.string() }),
  /** Attach today's assistant conversation as an agent-only note. */
  include_chat: z.boolean(),
});
export type OpenSupportRequestWire = z.infer<typeof openSupportRequestSchema>;

export const openSupportRequestResponseSchema = z.object({ key: supportRequestFields.key });

/** `POST …/support/requests/:key/messages` — answered `204`. */
export const replyToSupportRequestSchema = z.object({ body: z.string().min(1).max(MAX_SUPPORT_MESSAGE_LENGTH) });
export type ReplyToSupportRequestWire = z.infer<typeof replyToSupportRequestSchema>;
