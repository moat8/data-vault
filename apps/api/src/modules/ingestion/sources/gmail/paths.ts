import { sanitiseLeaf, stableIdToken } from "../../../export/path-rules.js";
import { GMAIL_NO_SUBJECT, GMAIL_THREAD_KIND, type GmailAttachmentRaw, type GmailThreadRaw } from "./raw.js";

/**
 * **Where a Gmail thread lands in the Vault**.
 *
 * ```
 * gmail/<address>/<yyyy>/<mm>/<subject>__<threadId>.md
 * ```
 *
 * One pure function over `GmailThreadRaw` and nothing else. no `Entity`, no Gmail API response, no
 * I/O. **nothing enters a thread's `.md`, or its path, that can change while the Connection
 * lives**. Every field this
 * module reads is either an immutable property of a rendered message (`receivedAt`. `subject`) or one
 * of the two admitted Connection-level inputs (`threadId`. `labelIds` is reachable from `raw` and is **never read here** — a relabelling
 * moves no message and must move no file.
 *
 * ## What it does not do, and why each absence is a decision
 *
 * **It does not sanitise.** The segments below are raw: a subject with a `/` in it comes back with
 * the `/` still in it. The Exporter is the one place that decides how a name looks on disk
 * [`vault-file.ts`: *"Sanitised by the Exporter, never by the Normalizer"*], and sanitising here would
 * run the rules twice — a second hash suffix on an already-clipped subject. The one exception is the
 * id token, which is built with `stableIdToken` because the Exporter *validates* with that same
 * function and the two must not drift [`path-rules.ts`, `leafCarriesStableId`].
 *
 * **It has no `undated/` arm, because it has no `undefined` to branch on.** `GmailThreadRaw.receivedAt` is non-optional by construction, so the bucket is total and the prototype's
 * `gmail/threads/undated/` is deleted rather than retained defensively.
 *
 * **There is no `DrivePlacementFacts` analogue, and the absence is load-bearing.** Drive needed one
 * because its census computes a path for an object it deliberately did not fetch. Gmail's census
 * entry is `{sourceObjectId, kind, version}` — `CensusEntry` carries no path [`source-plugin.ts`] —
 * and the one other caller that names an object it could not render, the oversized thread's
 * `format=metadata` re-request, still builds a whole `GmailThreadRaw` because
 * `metadata` returns every header and every `internalDate`. Nothing here ever needs less than the raw
 * pocket, so nothing here is narrowed to pretend otherwise.
 */

/**
 * **The corpus segment, and it names the corpus rather than the connector**.
 *
 * It is deliberately **not** `GMAIL_SOURCE_TYPE` re-exported, though today the two strings coincide.
 * `GOOGLE_DRIVE_CORPUS_SEGMENT` is the precedent and the reason is visible there: three Sources write
 * into `google_drive/`, so the segment is a statement about the *tree* while the source type is a
 * catalog key, and one constant serving both would silently rename a person's whole Vault the day a
 * catalog key changed.
 */
export const GMAIL_CORPUS_SEGMENT = "gmail";

/**
 * ⚠ **`GMAIL_THREAD_KIND` is imported and never restated here** [`raw.ts`, which owns it].
 *
 * `VaultFile.kind` is half of Manifest identity, and the Extractor stamps the same
 * string on every census entry and on `EntityCore.kind` — so a second spelling in this file would be a
 * census naming rows the Manifest does not hold, and reconciliation deleting the Connection's whole
 * corpus. One kind, one file, one Entity: `vault-file.ts`'s repeated-kind refusal is never approached,
 * because attachments are **not enumerated**  and *"an email and its attachment"* stays
 * an illustration in that file's doc comment rather than becoming an instance of it.
 */

/** The Normalizer's own punctuation between the readable half of a leaf and the id it must carry. */
const LEAF_ID_SEPARATOR = "__";

/** Every thread file is markdown, so the extension is a fact rather than a convention. */
const LEAF_EXTENSION = ".md";

/**
 * Where one thread lands, and the two values that identify it in the Manifest alongside its path.
 *
 * `sourceObjectId` and `kind` come back with the segments for `driveVaultPath`'s reason.
 */
export interface GmailVaultPath {
  /** Directory levels then the leaf, **unsanitised** — see the header. */
  readonly segments: readonly string[];
  /** For `providerObjectId`, and the same string that appears in the leaf. */
  readonly sourceObjectId: string;
  /** For `VaultFile.kind`. */
  readonly kind: typeof GMAIL_THREAD_KIND;
}

/**
 * **The stable object id: the bare `threadId`, never compounded**.
 *
 * `<fileId>~<sheetId>` exists for Drive because one API object (a spreadsheet) yields several Vault
 * objects (its tabs). One Gmail thread yields one file, so there is nothing to disambiguate, and a
 * compound id here would be a second identity scheme with no second object to justify it.
 *
 * A function rather than a field read at three call sites, for `driveSourceObjectId`'s reason: the
 * Extractor builds `Entity.stableId` from it and the leaf below carries it, and the Exporter fails the
 * read when the two disagree — one computation is what stops them disagreeing.
 */
export function gmailSourceObjectId(thread: Pick<GmailThreadRaw, "threadId">): string {
  return thread.threadId;
}

/**
 * **The subject, as all three places must render it**.
 *
 * The `#` heading, `moat8_title` and the leaf show the same string, and they show it because they are
 * the same call rather than because three call sites were written carefully. Never localised, because a locale change would otherwise
 * move every subjectless thread in the Vault.
 *
 * ⚠ **The fallback is applied here as well as in the Extractor, and that is not redundancy.**
 * `GmailThreadRaw.subject` is documented as *already* carrying the constant, and this function does
 * not depend on that being true: the failure it prevents is a leaf of `__<threadId>.md` — a name that
 * opens with the Normalizer's own separator and reads as a bug in the Vault rather than as a mail with
 * no subject. A blank-but-present `Subject:` header is the live shape of it, and it is the one an
 * Extractor is most likely to pass through, so the guard is `trim()`-based rather than an emptiness
 * test. The alternative — trusting the field and asserting elsewhere — buys nothing and costs the
 * one thing the Exporter cannot check for us.
 */
export function gmailThreadTitle(thread: Pick<GmailThreadRaw, "subject">): string {
  return thread.subject.trim().length === 0 ? GMAIL_NO_SUBJECT : thread.subject;
}

/**
 * **The path.**
 *
 * ```
 * gmail/alice@example.com/2026/06/Q3 renewal — Acme__1839a2f0c4b5d6e7.md
 * ```
 *
 * | Segment | Value | Fixed? |
 * |---|---|---|
 * | 1 | `gmail` | fixed English constant, lowercase |
 * | 2 | the mailbox address, exactly `connections.provider_account_id` | per Connection, immutable for its life |
 * | 3 | `<yyyy>` of `min(internalDate)` over rendered messages, **UTC** | per object |
 * | 4 | `<mm>`, zero-padded, same instant | per object |
 * | leaf | `<subject>__<threadId>.md` | subject first; the id token is what `sanitiseLeaf` preserves |
 */
export function gmailVaultPath(thread: GmailThreadRaw): GmailVaultPath {
  const sourceObjectId = gmailSourceObjectId(thread);

  return {
    segments: [
      GMAIL_CORPUS_SEGMENT,
      // That rule governs segments that are
      // **ours** to name (`My Drive`, `Shared drives`). This one is exactly
      // `connections.provider_account_id` — the value the unique index `(vault_id, source_type,
      // provider_account_id)` is taken on, and the value a reconnect to a different account refuses
      // rather than overwrites  — so it cannot change under a Connection's feet, which is
      // the only property a durable path segment needs.
      //
      // ⚠ It exists at all because two Gmail Connections in one Vault are **structurally permitted**,
      // while a Gmail thread id is documented unique only *within* a mailbox. Under a bare `gmail/`,
      // a thread id shared across two mailboxes hits `manifest_files_vault_id_path_key`.
      //
      // `@` and `.` are absent from `path-rules.ts`'s `ILLEGAL` set, so the segment on disk is the
      // same string the column holds; an address over 120 bytes truncates deterministically with a
      // hash suffix, so it stays stable rather than becoming unwritable.
      thread.mailbox,
      // **`min(internalDate)` over the *rendered* set, in UTC**. The oldest and not
      // the newest, because a reply must not move the file and `min` over a set that only grows is the
      // only aggregate that survives an append; UTC and not server-local, because a server whose
      // timezone changed would move every file within eight hours of a month boundary
      // (`fixture-source.ts` already buckets with `getUTC*`, so this is the built idiom).
      //
      // The aggregate is the Extractor's. it is read here, never recomputed. `receivedAt` and `subject` anchor on the *same* message, so the header and the
      // path cannot disagree, and a second computation is a second chance for them to.
      String(thread.receivedAt.getUTCFullYear()).padStart(4, "0"),
      String(thread.receivedAt.getUTCMonth() + 1).padStart(2, "0"),
      leafFor(thread, sourceObjectId),
    ],
    sourceObjectId,
    kind: GMAIL_THREAD_KIND,
  };
}

/**
 * **`<subject>__<threadId>.md`, subject first**.
 *
 * The prototype's leaf was id-first and four doc comments cited it as the exemplar. Two arguments carried the reversal and neither is
 * about safety any more:
 *
 * - **A month folder listed id-first is a column of sixteen hex characters sorted by something that
 *   orders nothing.** Subject-first sorts alphabetically, which puts a conversation and its follow-ups
 *   adjacent and lets a person — or the agent these files are written for — scan a month.
 * - **One leaf idiom across the whole Vault**, `<readable>__<id>.<ext>`. Gmail was the only Source
 *   that would have spelled it the other way.
 *
 * `sanitiseLeaf` cuts around the id token and the subject is what gives way
 * (`path-rules.ts`), so a 200-byte Russian subject in front of a thread id yields
 * `<clipped subject>-<hash>__<threadId>.md` with the id and the `.md` both intact. A thread id is ~16
 * bytes against a 64-byte token cap, so a subject gets ~95 bytes before anything is cut at all.
 *
 * **A re-subjected thread therefore moves**, which reads on a Device as delete-then-create. It requires the *first* rendered message's own header to change, which
 * for received mail cannot happen, so the case is reachable only through a re-thread we cannot see.
 */
function leafFor(thread: GmailThreadRaw, sourceObjectId: string): string {
  return `${gmailThreadTitle(thread)}${LEAF_ID_SEPARATOR}${stableIdToken(sourceObjectId)}${LEAF_EXTENSION}`;
}

export type GmailAttachmentAddress = { readonly messageId: string; readonly partId: string; readonly key?: string };

function boundedComponent(value: string, max: number, nonempty = false): void {
  if (typeof value !== "string" || (nonempty && !value.length) || Buffer.byteLength(value, "utf8") > max ||
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(value)) !== value) {
    throw new Error("Invalid Gmail attachment address component");
  }
}

export function gmailAttachmentAddress(messageId: string, partId: string, key?: string): string {
  boundedComponent(messageId, 128, true);
  boundedComponent(partId, 256);
  if (key !== undefined) boundedComponent(key, 1024);
  return [key === undefined ? "ga" : "gs", ...[messageId, partId, ...(key === undefined ? [] : [key])]
    .map((value) => Buffer.from(value, "utf8").toString("base64url"))].join("~");
}

/** Canonical, reversible UTF-8; ignoreBOM preserves a Converter key's leading U+FEFF. */
export function parseGmailAttachmentAddress(address: string, kind: string): GmailAttachmentAddress {
  const encoded = address.split("~");
  const prefix = kind === "uploaded_file" ? "ga" : kind === "spreadsheet_tab" ? "gs" : undefined;
  if (!prefix || encoded[0] !== prefix || encoded.length !== (prefix === "ga" ? 3 : 4) || address.length > 1884) {
    throw new Error("Invalid Gmail attachment address kind or arity");
  }
  const values = encoded.slice(1).map((value) => {
    if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) throw new Error("Invalid Gmail attachment encoding");
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw new Error("Noncanonical Gmail attachment encoding");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  });
  const [messageId, partId, key] = values as [string, string, string | undefined];
  if (gmailAttachmentAddress(messageId, partId, key) !== address) throw new Error("Invalid Gmail attachment address");
  return { messageId, partId, ...(key === undefined ? {} : { key }) };
}

export function gmailAttachmentVaultPath(raw: Omit<GmailAttachmentRaw, "content">): {
  segments: readonly string[]; sourceObjectId: string; kind: "uploaded_file" | "spreadsheet_tab";
} {
  const sourceObjectId = gmailAttachmentAddress(raw.messageId, raw.partId, raw.key);
  const stem = raw.filename.replace(/\.[^.]*$/, "") || "attachment";
  const sheet = raw.key === undefined ? "" : ` — ${raw.sheetTitle || "sheet"}`;
  const ext = raw.key === undefined ? raw.extension ?? "md" : "csv";
  return {
    segments: [GMAIL_CORPUS_SEGMENT, raw.mailbox, "attachments", `${stem}${sheet}__${stableIdToken(sourceObjectId)}.${ext}`],
    sourceObjectId, kind: raw.key === undefined ? "uploaded_file" : "spreadsheet_tab",
  };
}

/** Same raw leaf and address as the Exporter; parents must not invent another naming rule. */
export function gmailAttachmentLeaf(raw: Omit<GmailAttachmentRaw, "content">): string {
  const placement = gmailAttachmentVaultPath(raw);
  return sanitiseLeaf(placement.segments.at(-1)!, placement.sourceObjectId);
}
