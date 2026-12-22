import type { CalendarConfig } from "./config.js";

/**
 * **Which calendars this Connection reads — the two most dangerous lines in the plugin, in a file and
 * a test of their own**.
 *
 * It is twenty lines and it gets a module because two rules meet here, each of them reads like a bug
 * to somebody who does not know why, and getting either wrong is a Vault-scale defect. Drive's
 * `enumerable.ts` exists for the same reason: *the law is one function, and everything else in the
 * plugin defers to it.*
 *
 * ```
 * 1.  entries:= calendarList.list(showHidden=true, showDeleted=false, maxResults=250), drained
 * 2.  selectedIds:= config.selection.length > 0 ? config.selection: entries.map(e => e.id)
 * 3.  readableIds:= selectedIds.filter(…)          ← the two rules
 * ```
 *
 * ## What the caller owes this function
 *
 * `entries` is the **drained** `calendarList.list`, taken with `showHidden=true` and `showDeleted=false`
 * stated explicitly rather than inherited. `showHidden`'s default is `false`, and
 * inheriting it would let *the default listing narrow the corpus by a display preference* — silently,
 * and in the direction ruling 2 forbids. `selected` and `hidden` are **never** consulted here or
 * anywhere: *a selection names which data, not its display state*, and treating a sidebar tidy-up as a
 * corpus change turns a UI click into a deletion on somebody's disk.
 *
 * The listing runs on **every** read whether or not `selection` is empty — it is needed to expand an
 * empty selection, to apply rule 2 below, and to supply `moat8_calendar`. **1 + one page per selected calendar**.
 *
 * ## ⚠⚠ Never intersect `selection` with `calendarList`
 *
 * De-listing a calendar is a **different operation at Google** from losing access to it — *"CalendarList
 * … entries that a user has added to their list"* against *"Calendars … all existing calendars"* — and
 * whether `events.list` still succeeds on a de-listed-but-accessible calendar is undocumented. An
 * Extractor that reads only the intersection turns an absent entry into **no call, no error, and an
 * empty corpus for that calendar**. the silent-empty failure mode arriving through a door the
 * classifier cannot see, and the single change that makes `errors.ts`'s row 17. **never fire, while looking correct in review**.
 *
 * That is why {@link calendarsToRead} answers with **ids the caller must call**, not with entries the
 * caller can read fields off. An absent calendar has no entry to hand back, and a signature that
 * returned entries would make the intersection the *easy* way to write the Extractor.
 *
 * ## ⚠⚠ A present entry saying `freeBusyReader` is a different fact, and it always suppresses
 *
 * It is not absence. It is Google stating, in a documented closed enum, that the role *"does not
 * allow access to event details"*. Dropping it is a
 * **positive observation**, not a membership check — and keeping it risks one colleague's free/busy
 * share failing every pulse of this Connection for ever, which is the hazard the amendment was ruled
 * to prevent.
 *
 * The two rules give opposite answers for exactly one case. an id **explicitly in `selection`** whose
 * entry is **present** and says `freeBusyReader`, reachable in one gesture when a colleague downgrades
 * a share on a calendar the person had already picked. **absence never suppresses a call; a present entry saying
 * `freeBusyReader` always does.** 27 A4 forbids dropping a call because an id is *absent*; it says
 * nothing about dropping one because a *present* entry states there is nothing to read. One is an
 * inference from silence, the other is an observation.
 *
 * ⚠ **The accepted cost, stated so it can be overturned by reading**: a downgrade to
 * `freeBusyReader` deletes that calendar's files at the next pulse, silently, with no skip entry.
 * That is byte-for-byte what an un-share already costs under `selection: []`, and it is strictly
 * better than the alternative, which is a Connection that fails for ever over somebody else's sharing
 * setting. *Rejected: applying the exclusion only when `selection` is empty* — it makes an explicit
 * selection a route around a ruling, and it is the version somebody writes
 * alone. *Rejected: skipping it with a `skipped` entry* — there is no true `SourceOutcome` for *"this
 * container has nothing readable in it"*, and a false one costs the deletion permit for a routine
 * condition.
 */

/**
 * The two fields of a `CalendarListEntry` this law reads.
 *
 * Declared here rather than imported from `calendar-api.ts`, so the corpus law is a pure function
 * with no wire type and no I/O behind it and its test needs neither — the richer entry is
 * structurally assignable. `accessRole` is optional because a body that omits it is a body we must
 * still answer for, and the answer is in {@link offersEventDetails}.
 */
export interface CalendarCorpusEntry {
  readonly id: string;
  readonly accessRole?: string | undefined;
}

/**
 * ⚠ **The one `accessRole` value that means *there is nothing here to read*** — *"provides read
 * access to free/busy information"*, and Google's own definition adds that it *"does not allow access
 * to event details"*.
 *
 * The other four (`reader`, `writer`, `owner`, and `none`, which `calendarList` does not return for a
 * listed calendar) are not consulted: a Connection reads what it can see, and a role that grants more
 * than `reader` grants no different corpus.
 */
export const CALENDAR_FREE_BUSY_ACCESS_ROLE = "freeBusyReader";

/**
 * Whether a **present** `calendarList` entry offers event details at all.
 *
 * Two callers and they ask the same question for different reasons: this file drops such a calendar
 * from the read, and `selection.ts` does not **offer** it in the picker — because offering a choice
 * the read then refuses is the *screen inviting a choice we do not honour* failure
 * (`gmail/selection.ts`), and it would put an id into `selection` that the rule below then drops
 * silently for ever.
 *
 * ⚠ **An entry with no `accessRole` at all is readable.** The field is documented as always present,
 * so its absence is an unfamiliar response rather than a statement about access — and the
 * conservative answer for *"a calendar Google told us about and said nothing about"* is to call it
 * and let `errors.ts` place whatever comes back. Refusing on a missing field would hide a person's
 * calendar from them with no way to ask for it.
 */
export function offersEventDetails(entry: CalendarCorpusEntry): boolean {
  return entry.accessRole !== CALENDAR_FREE_BUSY_ACCESS_ROLE;
}

/**
 * **The calendars this read must call `events.list` on, in order.**
 *
 * Read the module header before changing anything here: both filters below look like bugs from one
 * side and both are rulings.
 *
 * The answer is a list of **ids**, deduplicated, in the person's own selection order (or in the
 * listing's order when the selection is empty). Order is not a purity input — nothing in a rendered
 * file depends on which calendar was read first — but it is stable, so a read's request sequence and
 * its logs are reproducible.
 */
export function calendarsToRead(
  entries: readonly CalendarCorpusEntry[],
  selection: CalendarConfig["selection"],
): readonly string[] {
  // **Empty means the whole corpus** — the convention no schema can decide
  // (`source-registry.ts`), stated in `config.ts`'s own comment and applied here.
  //
  // An explicit selection and
  // an empty one are **not perfectly equivalent sets**. Empty means *what `calendarList` returns
  // today*; an explicit id means *that calendar for as long as it answers*.
  const selectedIds = selection.length > 0 ? selection : entries.map((entry) => entry.id);

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const readable: string[] = [];
  // A `Set` because a config holding one id twice would otherwise be read twice, and two identical
  // Entities in one walk collide on `manifest_files_vault_id_path_key`. Drive's own sentence for its dedupe: *prevention is cheaper than
  // detection*.
  const seen = new Set<string>();

  for (const id of selectedIds) {
    if (seen.has(id)) continue;
    seen.add(id);

    const entry = byId.get(id);

    // ⚠⚠ **ABSENCE NEVER SUPPRESSES A CALL** [27 A4; module header]. De-listing is not un-sharing,
    // and an intersection here makes `errors.ts`'s row 17 inert with nothing saying so.
    if (entry === undefined) {
      readable.push(id);
      continue;
    }

    // ⚠⚠ **A PRESENT ENTRY SAYING `freeBusyReader` ALWAYS DOES** [ruling 2 as amended; module
    // header]. A positive observation in a documented closed enum, not an inference from silence.
    if (offersEventDetails(entry)) readable.push(id);
  }

  return readable;
}
