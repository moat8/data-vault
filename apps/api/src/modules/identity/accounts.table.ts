import { sql } from "drizzle-orm";
import { pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { idColumn, timestampColumns } from "../../platform/db/columns.js";

/**
 * The first real table, and the root
 * of L1's identity graph: `accounts → vaults (1:1) → everything else`.
 *
 * Columns are L1's line for this table — `id, google_sub (unique), email, created_at, updated_at` —
 * plus three typed settings: the analytics objection, plan-choice completion, and the
 * tips-and-offers email opt-out. No generic onboarding state or settings table — which
 * lifecycle notices an Account has been sent is a row each in `account_email_notices`
 * [`email-notices.table.ts`], not a column per notice here:
 *
 * - **No password column, ever**. Sign-in by email is a
 *   *link*, not a secret this table stores: the
 *   credential is a sealed token that lives for fifteen minutes and is never written down here.
 * - **No `deleted_at`.** Account deletion is a hard delete.
 * - **No role, plan or quota column**.
 *
 * ## Two identities on one Account
 *
 * `google_sub` is **nullable** as of the magic link: an Account created by an emailed link has never
 * met Google and has no subject id to record, and a column that lied about that (an empty string, a
 * synthetic id) would be a value the unique index below would have to defend against forever.
 * `email` is the second identity, unique on `lower(email)` — the sign-in lookup is `google_sub`
 * first, then the address, so a Google sign-in with the same verified email lands on the Account the
 * link created rather than on a second one [`sign-in.service.ts`].
 *
 * `vaults` is not here: it is L1's, and it arrives with the transaction that creates an Account
 * and its Vault together. `accounts` therefore has **no `vault_id`**, which is the entire reason
 * its repository lives under `unscoped/` — see
 * [`unscoped/accounts.repository.ts`](./unscoped/accounts.repository.ts).
 *
 * Convention check for the next table added here: `*.table.ts` is the filename pattern
 * `drizzle.config.ts` collects. A table in a file named anything else is invisible to
 * `drizzle-kit generate` and will not get a migration.
 */
export const accounts = pgTable(
  "accounts",
  {
    id: idColumn(),
    /**
     * Google's stable subject id — the identity Google knows this person by. Never the email, which
     * Google lets a user change. **Null** when no Google sign-in has ever happened on this Account
     * [D2]; a first Google sign-in on the same address fills it in.
     */
    googleSub: text("google_sub"),
    email: text("email").notNull(),
    /**
     * When this Account objected to product analytics; **null** is no objection. Set and cleared by the person on the Settings screen. The analytics sender reads it
     * before every batch, so an objection stops events still queued in memory as well.
     */
    analyticsObjectedAt: timestamp("analytics_objected_at", { withTimezone: true }),
    /** First Free choice or server-verified Pro; never reset by a later plan change. */
    planChoiceCompletedAt: timestamp("plan_choice_completed_at", { withTimezone: true }),
    /**
     * When this Account opted out of tips and offers by email; **null** is no opt-out.
     * Stamped as the Account is created, from the choice made at sign-up — a time rather than a
     * boolean, in the shape of `analytics_objected_at`, so the record says when the choice was made.
     * Accounts that existed before the sign-in screen offered the choice were stamped by migration
     * 0056: they were never offered it, so they start opted out, like an Account a step-up creates.
     */
    tipsOptedOutAt: timestamp("tips_opted_out_at", { withTimezone: true }),
    ...timestampColumns(),
  },
  (table) => [
    // Load-bearing, not a lookup index: it is what makes a second sign-in by the same Google
    // account find the existing row instead of creating a second Account. Postgres
    // treats NULLs as distinct in a unique index, so the rows with no `google_sub` do not collide.
    uniqueIndex("accounts_google_sub_key").on(table.googleSub),
    // The email identity [D2], and load-bearing in the same sense: **on `lower(email)`**, because
    // `Ada@example.com` and `ada@example.com` are one mailbox and two Accounts for one mailbox is
    // exactly the duplicate this index exists to make impossible. The server normalises to lower
    // case before it looks anything up, so the index is also the lookup's.
    uniqueIndex("accounts_email_lower_key").on(sql`lower(${table.email})`),
  ],
);

export type AccountRow = typeof accounts.$inferSelect;
