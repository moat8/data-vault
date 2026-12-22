import { z } from "zod";
import { isoTimestamp, nullableIsoTimestamp } from "./dashboard-primitives.js";

/**
 * **The group list: every group a bot has heard from, and what Moat8 does with it**.
 *
 * One control per group, *Leave*, and nothing else. Like pairing, nothing here names the
 * provider: the routes are `…/connections/:id/admissions`, a Connection with no list answers `404` as an
 * unknown id does, and every sentence is the plugin's — the reasons resolved on the server, the footnote
 * and the discarded line served on the catalog row ({@link sourceAdmissionWordsSchema}).
 *
 * ⚠ **No chat id, no user id — one id only: the group's row id**. It is ours, opaque, and
 * names no chat or user; *Leave* names its group by it, and nothing else on the wire could name one.
 */

/**
 * **A group's state, in the list's own closed vocabulary**. The four admissions, and
 * `removed` — display only: the bot left or was removed and the group was not refused. The page draws
 * each with a generic word of its own; everything Source-specific about it is in `reason`.
 */
export const ADMISSION_STATES = ["pending", "collecting", "refused", "stopped", "removed"] as const;

export const admissionStateSchema = z.enum(ADMISSION_STATES);

export type AdmissionStateWire = z.infer<typeof admissionStateSchema>;

/** One group, as the list shows it. */
export const admissionSchema = z.object({
  /** The group's row id — ours, opaque, never a chat id: what *Leave* names the group by. */
  id: z.string().min(1),
  /** The group's current title, cleaned for display; `(untitled)` when there is none to show. */
  title: z.string().min(1),
  state: admissionStateSchema,
  /** Why it is in that state — the plugin's sentence, resolved on the server when the list is read. */
  reason: z.string().min(1),
  /** What the Owner has to do about it, in the plugin's words, or `null` when nothing. */
  action: z.string().min(1).nullable(),
  /** Since when the group has been in this state. */
  since: isoTimestamp,
  /** The newest stored message's time, or `null` for a group with none. */
  last_message_at: nullableIsoTimestamp,
  /**
   * **Messages from before this were deleted unread** — held with no decision for three days, then
   * discarded — or `null` when none ever were. The page puts it in the served `discarded` sentence.
   */
  discarded_before: nullableIsoTimestamp,
  /**
   * **When the group became a supergroup** — and stayed one group — or `null` when it did not. The page puts it in the served `migrated` sentence.
   */
  migrated_at: nullableIsoTimestamp,
  /** Whether *Leave* is offered: the bot is recorded as still in the group. */
  can_leave: z.boolean(),
});

export type AdmissionWire = z.infer<typeof admissionSchema>;

/**
 * `GET /api/dashboard/connections/:id/admissions` — the group list, in the order the page draws it:
 * what needs the Owner first (a failed leave, a group waiting), then the groups collected, the newest
 * message first, then stopped, removed and refused. Never step-up gated.
 */
export const admissionsResponseSchema = z.object({
  admissions: z.array(admissionSchema),
});

export type AdmissionsResponseWire = z.infer<typeof admissionsResponseSchema>;

/**
 * `204` with no body once Telegram said so, and nothing recorded when it did not. Never step-up
 * gated: leaving only narrows what is collected, and adding the bot again undoes it. `z.undefined()`, as
 * logout's, so a server that starts answering a body here fails at the edge.
 */
export const leaveGroupResponseSchema = z.undefined();

/**
 * **The group list's words, in the plugin's own voice — served on the catalog row as `admissions`, or
 * `null` for a Source with no group list**. The page draws the list only when this is
 * non-null, so the web client never types the provider's name.
 *
 * `discarded` and `migrated` are templates: the page puts the date it formats from a row's
 * `discarded_before` or `migrated_at` where `{date}` stands.
 */
export const sourceAdmissionWordsSchema = z.object({
  /** Under the list: which groups it cannot show, and why. */
  footnote: z.string().min(1),
  discarded: z.string().min(1),
  migrated: z.string().min(1),
});

export type SourceAdmissionWordsWire = z.infer<typeof sourceAdmissionWordsSchema>;
