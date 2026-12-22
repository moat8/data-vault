import {
  type DisplayDeclaration,
  type EnumerationDeclaration,
  type ResolvedNotice,
  resolveNotices,
} from "../ingestion/source-plugin.js";
import type { ConnectionRow } from "./connections.table.js";

/**
 * **A `connections` row as the Dashboard API returns it**.
 *
 * One function, so `GET /api/dashboard/connections/:id/config`, `PUT …/config` and
 * `POST …/disconnect` cannot describe the same row three different ways. It is camelCase here and
 * `snake_case` on the wire; the global interceptor is the one place that translation happens, and `packages/contract`'s `connectionSchema` is this shape spelled the other way.
 *
 * ## What it must never carry, and the reason it is stated rather than assumed
 *
 * **No credential and no fragment of one** — not the access token, not its expiry, not the refresh
 * token, at any Connection state. The row it is handed does not contain one (`credentials` is a
 * separate table this module never joins to here), so this is a property of the input rather than a
 * discipline of the output; the sentence exists so that a later field added "for the UI" has to
 * argue with it.
 *
 * `granted_scopes` and `provider_account_id` *are* returned: the first is what the provider agreed
 * to and is public knowledge, and the second is the mailbox the user themselves authorized and is
 * the only way `different_account` can ever be explained to them.
 *
 * ## `sync_mode` is derived, not stored, and that is the point
 *
 * The three columns behind it — `cursor`, `force_full_next_read` and `cursor_reset` — are the read
 * path's, and a fourth column that *said* what the next read would be could disagree with them. So
 * the answer is computed from them here, at the moment it is asked, and `sync_mode_reason` names
 * which of them decided:
 *
 * - `census` — the plugin declares `census`, so this Source re-lists its whole corpus every sync
 *. *"Your whole mailbox is re-listed on every sync. That
 *   is the cheap path — a listing costs about a thousandth of a read — so nothing here is degraded
 *   and nothing is missing."*
 * - `not_supported` — the plugin declares `alwaysFull`, so every sync reads this Source in full. *"This source is read in full on every sync. Nothing is degraded and nothing
 *   is missing."* ⚠ **Source-neutral, and it has to be**: the copy here named a
 *   Source this catalog does not contain, and called the mode a missing
 *   capability — false of the Source that made this value load-bearing, since Google Calendar
 *   **has** an incremental read (`syncToken`) and declines it because a full read of a calendar
 *   costs the same as a delta of it. One sentence, true of every `alwaysFull` Source there will ever
 *   be. The enum member's name stays as it is, on the wire and here, as ruled.
 * - `never_read` — no cursor, nothing has completed. Not an error and the UI should not say it is.
 * - `cursor_lost` — the runtime discarded a position. *"Google Drive is being read
 *   in full every time — the saved position was lost on 3 August; this costs quota but loses
 *   nothing."*
 * - `selection_changed` — a config write set `force_full_next_read`. The dropped
 *   files are still on the user's disk until that read completes, which the UI owes them plainly.
 *
 * ## ⚠ `not_supported` is answered first, and it was missing entirely
 *
 * The build dropped it, so an `alwaysFull` Connection with fifty
 * completed reads behind it answered **`never_read`** — a word the contract defines as *"no read has
 * completed yet"*, which is simply false, and which the parallel UI worktree reads from the contract
 * rather than from the ticket. Restoring it needs no column: `EnumerationDeclaration` is a plugin
 * fact, and the call sites already hold the plugin.
 *
 * It is answered **before** the other three because the other three say *why this Connection's
 * incremental read degraded*, and a Source that never had one has not degraded. A Connection with
 * both `alwaysFull` and `force_full_next_read` says `not_supported` for that reason: *"you narrowed
 * the selection"* would imply the narrowing is why the read is full, and it is not. Among the
 * remaining three `force_full_next_read` still wins, because it is the deliberate act.
 *
 * ## ⚠ `census` is answered before even that, and for a stronger reason
 *
 * A census Source stores a cursor, so the built union would have called it `incremental` — and when
 * that cursor is absent, `never_read`, and when it was discarded, `cursor_lost`. **All three are
 * false about it.** Its cursor is a *quiescence token*: a note that the corpus had not changed at
 * the end of the last read, so the next one can skip the listing. It is not a position, nothing
 * resumes from it, and losing it costs one extra listing — about a thousandth of a read. So a census
 * Connection is `full` unconditionally, with reason `census`, and *nothing else this union can say
 * is true of it*. The runtime stops writing `cursor_reset` for one (`ingestion/source-runtime.ts`,
 * `#recordCursorReset`), because *"the saved position was lost on 3 August"* is a sentence about a
 * degradation that did not happen and that an operator would act on.
 *
 * ⚠ **A widening still nulls the cursor and still stamps the column**, and must: that is what makes
 * the next read re-list rather than trust the token, and the two connect-path writers are the same
 * for every Source. What changes is only the *reason reported* — this function answers `census`
 * before it ever consults `cursorReset`, so a widened census Connection is never described as one
 * that lost a position.
 */

export type SyncMode = "full" | "incremental";
export type SyncModeReason = "census" | "not_supported" | "never_read" | "cursor_lost" | "selection_changed";

/** What the view needs to know that a `connections` row cannot say — both facts are the plugin's. */
export interface ConnectionViewContext {
  /** Whether `GET /api/dashboard/connections/:id/browse` answers for this Source. */
  readonly supportsBrowse: boolean;
  /**
   * The Source's `enumeration` declaration, or `undefined` when this build registers no such
   * Source. `undefined` deliberately answers nothing rather than guessing: a Connection naming a
   * Source we do not have cannot be read at all, and claiming it has an incremental mode would be
   * inventing a fact about a plugin that is not here.
   */
  readonly enumeration: EnumerationDeclaration | undefined;
  /**
   * The words the Source declares for its notices, which the view resolves the stored keys against
   * **now**. Absent for a Source that declares none, or one this build
   * does not register: a stored key with no words is not served.
   */
  readonly notices?: DisplayDeclaration["notices"];
  /**
   * **The picker's own line, in the plugin's words**  — `plugin.selection?.note`,
   * `undefined` for every Source but Notion (and for one this build does not register).
   */
  readonly selectionNote?: string;
}

export interface ConnectionView {
  readonly oauthDestination?: { readonly origin: string; readonly region?: string; readonly environment?: string };
  readonly id: string;
  readonly sourceType: string;
  readonly state: string;
  readonly tariffPaused: boolean;
  readonly providerAccountId: string | null;
  readonly connectedAt: string | null;
  readonly config: Record<string, unknown>;
  readonly grantedScopes: readonly string[] | null;
  readonly syncMode: SyncMode;
  readonly syncModeReason: SyncModeReason | null;
  readonly lastFullReadAt: string | null;
  readonly cursorReset: { readonly at: string; readonly reason: string } | null;
  readonly supportsBrowse: boolean;
  /** What the Source asks the person to fix outside Moat8, in the plugin's words. */
  readonly notices: readonly ResolvedNotice[];
  /** The line under the picker, in the plugin's words. `undefined` for every Source but Notion. */
  readonly selectionNote: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function toConnectionView(row: ConnectionRow, options: ConnectionViewContext): ConnectionView {
  const census = options.enumeration?.kind === "census";
  const alwaysFull = options.enumeration?.kind === "alwaysFull";
  // ⚠ `census` joins the `full` computation and does **not** consult `row.cursor`: a census Source
  // that holds a quiescence token still re-lists its whole corpus, so calling it `incremental`
  // because a column is non-null would describe a read model it does not have.
  const full = census || alwaysFull || row.forceFullNextRead || row.cursor === null;
  return {
    id: row.id,
    sourceType: row.sourceType,
    state: row.state,
    tariffPaused: row.tariffPaused,
    providerAccountId: row.providerAccountId,
    connectedAt: row.connectedAt?.toISOString() ?? null,
    config: row.config,
    grantedScopes: row.grantedScopes,
    syncMode: full ? "full" : "incremental",
    syncModeReason: reasonFor(row, { census, alwaysFull }),
    lastFullReadAt: row.lastFullReadAt?.toISOString() ?? null,
    cursorReset: row.cursorReset,
    supportsBrowse: options.supportsBrowse,
    notices: resolveNotices(row.notices, options.notices),
    selectionNote: options.selectionNote,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function reasonFor(row: ConnectionRow, plugin: { census: boolean; alwaysFull: boolean }): SyncModeReason | null {
  // First, and unconditionally: `never_read`, `cursor_lost` and `selection_changed` are all
  // statements about a read model a census Source does not have. Even the
  // deliberate act — a narrowed selection — says nothing here that `census` does not already say,
  // because the next read re-lists everything whether or not anybody narrowed anything.
  if (plugin.census) return "census";
  if (plugin.alwaysFull) return "not_supported";
  if (row.forceFullNextRead) return "selection_changed";
  if (row.cursorReset !== null) return "cursor_lost";
  if (row.cursor === null) return "never_read";
  return null;
}
