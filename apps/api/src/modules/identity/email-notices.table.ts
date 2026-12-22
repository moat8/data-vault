import { pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { accounts } from "./accounts.table.js";

/**
 * **Which lifecycle email notices an Account has already been sent**. A row is the
 * statement *"this notice went to this Account"*, and the primary key `(account_id, kind)` is what
 * keeps that to one row per Account and kind. Deleting the row is how a notice is re-armed: once it
 * is gone, the same notice can go again. The one exception is `reconnect_needed`, which is sent once
 * per break rather than once: it is re-sent over its row, which moves `sent_at`, and the row is what
 * keeps a second one from going within 24 hours of the last (the flapping guard,
 * `reconnect-notices.service.ts`).
 *
 * A table rather than a timestamp column per notice on `accounts`: the kinds grow with the feature,
 * and `accounts` deliberately carries no generic onboarding state [`accounts.table.ts`].
 *
 * - **No `id`, no `created_at`/`updated_at`.** The pair is the identity and `sent_at` is the one time
 *   worth keeping: the time of the latest send. A notice is re-armed by deleting its row; only the
 *   reconnect notice moves `sent_at`, on a re-send. `manifest_file_memberships` is the precedent for
 *   a table keyed by its pair alone.
 * - **`account_id` cascades.** Deleting an Account is a hard delete, and
 *   the record of what it was sent goes with it.
 * - **`kind` is `text`, not a pg enum**, closed by
 *   `EmailNoticeKind` in the code that reads and writes it.
 *
 * No `vault_id`: a notice is about the Account, the tenant's root, so a repository over this table
 * belongs under `unscoped/` for the same reason the `accounts` one does.
 */
export const accountEmailNotices = pgTable(
  "account_email_notices",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    kind: text("kind").$type<EmailNoticeKind>().notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.accountId, table.kind] })],
);

/** The lifecycle notices an Account can be sent, once each until reset — `reconnect_needed` once per break. */
export type EmailNoticeKind =
  | "source_reminder"
  | "device_reminder"
  | "free_limit"
  | "updates_stopped"
  | "updates_stopped_reminder"
  | "reconnect_needed";
