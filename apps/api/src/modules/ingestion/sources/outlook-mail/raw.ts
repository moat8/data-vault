import type { OutlookAddress } from "../microsoft-graph/wire.js";

/**
 * **The `Entity.raw` seam of Outlook Mail: what the read produces and the file renders**. Frozen by the scaffold — no block changes it.
 *
 * Every timestamp is an ISO-8601 UTC string the projection has checked; at least one of the two is not
 * `null`. Every text is as Graph gave it in text form.
 */

export const OUTLOOK_MESSAGE_KIND = "message";

export interface OutlookAttachmentMeta {
  readonly name: string;
  readonly contentType: string;
  readonly size: number;
  readonly inline: boolean;
}

export interface OutlookMessageRaw {
  readonly account: string;
  readonly connectionName: string;
  readonly id: string;
  readonly subject: string;
  readonly folderPath: string;
  readonly conversationId: string;
  readonly internetMessageId: string;
  readonly webLink: string;
  readonly receivedAt: string | null;
  readonly sentAt: string | null;
  readonly from: OutlookAddress | null;
  readonly to: readonly OutlookAddress[];
  readonly cc: readonly OutlookAddress[];
  readonly bcc: readonly OutlookAddress[];
  readonly replyTo: readonly OutlookAddress[];
  readonly body: { readonly kind: "text" | "html" | "none"; readonly content: string };
  /** `none` — the message has no attachments; `listed` — `items` names them; `unlisted` — they exist, the listing was refused. */
  readonly attachments: { readonly state: "none" | "listed" | "unlisted"; readonly items: readonly OutlookAttachmentMeta[] };
}
