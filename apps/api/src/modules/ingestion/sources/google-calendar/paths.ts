import { stableIdToken } from "../../../export/path-rules.js";
import {
  CALENDAR_EVENT_SERIES_KIND,
  CALENDAR_NO_TITLE,
  type CalendarEventRaw,
  type CalendarSeriesRaw,
  calendarSeriesIdentity,
} from "./raw.js";

/**
 * **Where a Calendar series lands in the Vault**.
 *
 * ```
 * google_calendar/<provider account>/<calendarId>/<yyyy>/<mm>/<summary>__<calendarId>~<masterEventId>.md
 * ```
 *
 * One pure function over `CalendarSeriesRaw` and nothing else. no `Entity`, no Calendar API
 * response, no I/O. Under `alwaysFull` the law
 * has **no version to protect** [24 item 4]: change detection is `path ∨ content_hash` and both are
 * computed by this read from this read's own resources, so a path that reads a clock re-pages every
 * Device every pulse for ever and **nothing downstream can notice**. That is why the bucket below is
 * `getUTC*` over a **non-optional** field rather than a parse with a fallback.
 *
 * ## What it does not do, and why each absence is a decision
 *
 * **It does not sanitise.** The segments are raw: a meeting title with a `/` in it comes back with
 * the `/` still in it. The Exporter is the one place that decides how a name looks on disk
 * [`vault-file.ts`], and sanitising here would run the rules twice — a second hash suffix on an
 * already-clipped title. The one exception is the id token, built with `stableIdToken` because the
 * Exporter *validates* with that same function and the two must not drift
 * [`path-rules.ts`, `leafCarriesStableId`].
 *
 * **It has no `undated/` arm, because it has no `undefined` to branch on**.
 * `CalendarSeriesRaw.startsAt` is non-optional and computed once by the Extractor, so the bucket is
 * total — *a bucket reachable only by a bug is a bucket nobody debugs*. This is also the structural
 * answer to the prototype's worst path defect: `validDate` fell through to `new Date()` and moved
 * three files **every midnight** [`calendar-prior-art.md` §3.5]. A type with no arm for absence is
 * the only form of that prevention that survives a later author.
 *
 * **It does not default the account segment, because it cannot**. `account` is a
 * non-optional `string` on the raw pocket; the refusal that keeps it that way is the Extractor's
 * `CalendarAccountUnknown`, Gmail's `#requireMailbox` verbatim — *"a refused read costs a pulse; a
 * made-up path segment costs a person's folder layout for good"* (`gmail/extractor.ts`).
 */

/**
 * **The corpus segment, and it names the corpus rather than the connector**.
 *
 * It is deliberately **not** `GOOGLE_CALENDAR_SOURCE_TYPE` re-exported, though today the two strings
 * coincide exactly as Gmail's do. `gmail/paths.ts` carries the reason in built code: the segment is a
 * statement about the *tree* while the source type is a **catalog key**, and one constant serving
 * both would silently rename a person's whole Vault the day a catalog key changed.
 *
 * `google_calendar` with an underscore, matching `google_drive` and `gmail`. The prototype's
 * `google-calendar/` came from `short_name.replace(/_/g,"-")` — a mechanical transform of a catalog
 * key, which is the construction that sentence refuses.
 */
export const GOOGLE_CALENDAR_CORPUS_SEGMENT = "google_calendar";

/**
 * **The title, as all three places must render it**.
 *
 * The `#` heading, `moat8_title` and the leaf show the same string, and they show it because they are
 * the same call rather than because three call sites were written carefully.
 *
 * ⚠ **The guard is `trim()`-based and is applied here as well as in the Extractor, and that is not
 * redundancy** [`gmail/paths.ts`'s own ⚠, transposed]. The failure it prevents is a leaf of
 * `__<calendarId>~<eventId>.md` — a name that opens with the Normalizer's own separator and reads as
 * a bug in the Vault rather than as an event nobody titled. A blank-but-present `summary` is the
 * shape an Extractor is most likely to pass through, so an emptiness test is not enough.
 *
 * ⚠ **Two live populations reach {@link CALENDAR_NO_TITLE} and only one of them is untitled.** An
 * event whose details Google withheld arrives with `summary` simply absent — *stripped by omission,
 * not by substitution*, with no `"Busy"` placeholder — so a Vault
 * can hold two hundred files called `(no title)` that are not two hundred untitled meetings. That is
 * the provider's own answer to a sharing setting and it is not repaired here: inventing a better
 * human half (the organiser, the start time) would be us naming an object Google declined to name, in
 * a path an agent reads as fact. The distinction is made **inside** the file, by the
 * disclosure banner, which is where a reader can act on it.
 */
export function calendarSeriesTitle(series: { readonly master: Pick<CalendarEventRaw, "summary"> }): string {
  const summary = series.master.summary;
  return summary === undefined || summary.trim().length === 0 ? CALENDAR_NO_TITLE : summary;
}

/** The Normalizer's own punctuation between the readable half of a leaf and the id it must carry. */
const LEAF_ID_SEPARATOR = "__";

/** Every series file is markdown, so the extension is a fact rather than a convention. */
const LEAF_EXTENSION = ".md";

/**
 * Where one series lands, and the two values that identify it in the Manifest alongside its path.
 *
 * `sourceObjectId` and `kind` come back with the segments for `gmailVaultPath`'s reason.
 */
export interface CalendarVaultPath {
  /** Directory levels then the leaf, **unsanitised** — see the header. */
  readonly segments: readonly string[];
  /** `<calendarId>~<masterEventId>`, and the same string the leaf carries. */
  readonly sourceObjectId: string;
  /** For `VaultFile.kind`. */
  readonly kind: typeof CALENDAR_EVENT_SERIES_KIND;
}

/**
 * **The path.**
 *
 * ```
 * google_calendar/alice@example.com/alice@example.com/2026/08/Q3 planning__alice@example.com~5t6u7v8w9x.md
 * ```
 *
 * | Segment | Value | Fixed? |
 * |---|---|---|
 * | 1 | `google_calendar` | fixed English constant, lowercase, matching `google_drive` and `gmail` |
 * | 2 | the Google account, exactly `connections.provider_account_id` | per Connection, immutable for its life |
 * | 3 | the calendar's `CalendarListEntry.id`, **verbatim, for every calendar including the primary** | per object, immutable at the provider |
 * | 4 | `<yyyy>` of the master's `start`, **UTC** | per object |
 * | 5 | `<mm>`, zero-padded, same instant | per object |
 * | leaf | `<summary>__<calendarId>~<masterEventId>.md` | summary first; the id token is what `sanitiseLeaf` preserves |
 *
 * ⚠ **The calendar segment is the id and never the name**. A name is renameable, a
 * rename re-paths every file beneath it (≈1 250 per calendar, and on a Device a re-path is
 * delete-then-create), and Google **localises** the names of the calendars it generates for
 * everybody. The readable name is not lost: it moves into the file as `moat8_calendar`
 * (`normalizer.ts`). ⚠ For the **primary** calendar the address therefore appears twice —
 * `google_calendar/alice@example.com/alice@example.com/…` — because Google's primary calendar id
 * *is* the account address. Accepted, and the literal `primary` keyword was refused because the leaf
 * still carries `alice@example.com~<eventId>`, so the directory and the leaf would spell one calendar
 * two ways inside a single path.
 *
 * ⚠ **`#` and `@` reach disk unchanged and that is deliberate**: neither is in `path-rules.ts`'s
 * `ILLEGAL` set, so `en.usa#holiday@group.v.calendar.google.com` is the same string on disk, in the
 * config and in the Manifest. The `#` **is** dangerous in a **URL**, which is a different rule for
 * one string and belongs to the Extractor: the id is `encodeURIComponent`-ed into every request path. A single helper must not serve both.
 *
 * ⚠ **The bucket is the master's own start, so an active meeting lands in a year nobody looks in** — a
 * standup started in 2015 buckets in `2015/` for as long as it runs. The alternative,
 * the *next* occurrence, is a path that moves because time passed: ruling 4's own prohibition and the
 * prototype's midnight defect. And a timed event within one UTC offset of a month boundary buckets in
 * the neighbouring month — a file saying `moat8_starts_at: "2026-08-01T00:30:00+02:00"` sits in
 * `2026/07/`. Both are stated rather than discovered, and both are the price of a path that is a
 * function of the object rather than of the provider's serialisation or of the clock.
 */
export function calendarVaultPath(series: CalendarSeriesRaw): CalendarVaultPath {
  // ⚠ **The address is minted here through the one door and never spelled locally**: `calendarSeriesIdentity` is `seriesIdOf`'s only caller, and `series.seriesId` is
  // already its answer for the master. Building `${calendarId}~${seriesId}` by hand in this file
  // would be a second producer of an address, which is the construction whose failure — a fragment id
  // (`<masterId>_<basicTime>`) reaching `manifest_files.source_object_id` — **empties the Connection
  // with nothing saying so** (`google-drive/extractor.ts`).
  const identity = calendarSeriesIdentity(series.calendarId, { id: series.seriesId });

  return {
    segments: [
      GOOGLE_CALENDAR_CORPUS_SEGMENT,
      // That rule governs segments that
      // are **ours** to name. This one is exactly `connections.provider_account_id`.
      //
      // ⚠ It exists at all because two Calendar Connections in one Vault are **structurally
      // permitted**, while a calendar shared into two accounts' `calendarList`s produces
      // **byte-identical files under both Connections**. Under a bare
      // `google_calendar/` the second Connection's
      // write hits `manifest_files_vault_id_path_key`. firing on a configuration the product permits.
      series.account,
      series.calendarId,
      // **The master's own `start`, in UTC**. UTC and not server-local, because a
      // server whose timezone changed would move every file within a day of a month boundary
      // (`gmail/paths.ts` and `fixture-source.ts` already bucket with `getUTC*`, so this is the built
      // idiom). The aggregate is the Extractor's and is read here, never recomputed: the file states
      // this same instant's provider string, and a second computation is a second chance for the
      // header and the path to disagree.
      String(series.startsAt.getUTCFullYear()).padStart(4, "0"),
      String(series.startsAt.getUTCMonth() + 1).padStart(2, "0"),
      leafFor(series, identity.sourceObjectId),
    ],
    sourceObjectId: identity.sourceObjectId,
    kind: identity.kind,
  };
}

/**
 * **`<summary>__<calendarId>~<masterEventId>.md`, summary first**.
 *
 * Title-first is settled by both shipped Sources and by `path-rules.ts`'s own note that an id-first
 * third Source would be the first live caller of a dead branch. What is **not** settled anywhere else is what the compound id does to
 * the readable half, and it is this leaf's finding:
 *
 * | Calendar | `sourceObjectId` | token | title, uncut |
 * |---|---|---|---|
 * | primary (`alice@example.com`) | ~44 B | 44 B (whole) | **71 B** |
 * | group (`c_<32hex>@group.calendar.google.com`) | ~87 B | **64 B (clipped + hash)** | **≈51 B** |
 * | *(Gmail, for scale)* | 16 B | 16 B | 99 B |
 *
 * ⚠ **So a group calendar gives a meeting title about 51 bytes — roughly 25 Cyrillic characters —
 * before the Exporter cuts it and appends a hash.** `stableIdToken` caps the id at
 * `MAX_ID_TOKEN_BYTES` (64) and `sanitiseLeaf` spends `120 − 9 − |token|` on everything else, of
 * which `.md` is 3. That is a real fidelity loss on a real population and it is nobody's bug: it is
 * `<calendarId>~<masterEventId>`, which is required because **Google reuses one event id across the
 * calendars an invitation lands on**, so a bare event id is not unique inside one Connection. The
 * mitigation is that the full title survives in `moat8_title` and in the `#` heading — only the file
 * *name* is clipped — and that the cut is injective (eight hex of the SHA-256 of the original), so
 * two long titles never collide. `test/google-calendar-paths.test.ts` pins the arithmetic against the
 * real Exporter with a 300-character Cyrillic title, so it fails the day `MAX_ID_TOKEN_BYTES`, the
 * separator or the id shape moves.
 *
 * **Two hundred files called `(no title)` do not collide**, because every leaf carries its own id. Inventing a better human half — the organiser, the start time — would be us naming
 * an object Google declined to name, in a path an agent reads as fact. Refused for that reason and
 * not for effort.
 */
function leafFor(series: CalendarSeriesRaw, sourceObjectId: string): string {
  return `${calendarSeriesTitle(series)}${LEAF_ID_SEPARATOR}${stableIdToken(sourceObjectId)}${LEAF_EXTENSION}`;
}
