import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { REQUESTABLE_SOURCES, type CatalogSourceWire, type DashboardConnectionWire } from "@moat8/contract";
import { copy } from "../copy.js";
import { accountsAlreadyAdded } from "../dashboard/catalog.js";
import { catalogQueryOptions, connectionsQueryOptions, reportSourceClicked, requestSource } from "../dashboard/queries.js";
import { Button } from "../ui/Button.js";
import { Card, CardGrid } from "../ui/Card.js";
import { ConfirmDialog } from "../ui/Dialog.js";
import { ScreenFailure } from "../ui/Failure.js";
import { PageHeader } from "../ui/PageHeader.js";
import { Skeleton } from "../ui/Skeleton.js";
import { cx } from "../ui/cx.js";
import { SourceIcon, sourceIconFor } from "../ui/icons.js";
import { useSourceLimit } from "./source-limit.js";
import { VaultLine } from "./vault-line.js";
import styles from "./screens.module.css";

/**
 * **`/sources/new` — *what can I connect?***.
 *
 * ## Every word on a card is the plugin's, and that is the rule this screen exists to keep
 *
 * The name and the one-line blurb arrive on `GET /api/dashboard/catalog`, from the Source's own
 * `display` slot. So does the read-only
 * claim, as `read_only`, derived on the server by `isReadOnlyGrant` from the scopes the plugin
 * declares.
 * **Adding a Source is zero edits to this file**, which is the property a presentation map in
 * `apps/web` would have quietly cost; the one thing keyed by `source_type` here is the icon, and its
 * absence degrades a picture rather than a capability.
 *
 * ## `available: false` is a card with no button, and never a disabled one
 *
 * Settled in pass 1 on the Sources screen and binding here: a disabled control claims the ability
 * exists and is momentarily unavailable, which is a worse lie than silence. The card stays — an
 * unconfigured Source is *marked, not hidden*, because hiding it makes a
 * misconfigured deploy look like a smaller product and the absence is invisible in a bug report —
 * and it says, in a sentence a person can act on or knowingly ignore, why there is nothing to press.
 *
 * ## The plan gates setup before any provider instructions
 *
 * Connections supplies account counts and the plan's usage. At capacity, Billing confirms that
 * enforcement is enabled before setup links become Pro links. The catalog remains browsable.
 *
 * ## The last card asks for what is not here
 *
 * *Missing a source?* sends one analytics event and nothing else:
 * nobody answers it, so the person is thanked and that is all.
 */
export function SourceNewScreen() {
  const catalog = useQuery(catalogQueryOptions());
  const connections = useQuery({ ...connectionsQueryOptions(), refetchInterval: false });
  const sourceLimit = useSourceLimit(connections.data?.plan);
  const limitReached = sourceLimit.limit !== null;
  const failure = !catalog.data && catalog.isError ? { error: catalog.error, retry: catalog.refetch }
    : !connections.data && connections.isError ? { error: connections.error, retry: connections.refetch }
    : sourceLimit.error ? { error: sourceLimit.error, retry: sourceLimit.refetch } : null;

  const sources = catalog.data?.sources === undefined ? undefined : connectableFirst(catalog.data.sources);
  const added = connections.data?.connections ?? [];
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const shown = (sources ?? []).filter((source) => source.display_name.toLowerCase().includes(needle));

  return (
    <>
      <PageHeader title={copy.sourceNew.title} lede={copy.sourceNew.lede} />

      {/* At the limit, the notice Sources has — the same words and the same ways out [./vault-line.tsx]. */}
      {sourceLimit.limit !== null && connections.data ? <VaultLine line={connections.data.vault.line} plan={connections.data.plan} /> : null}

      {failure ? (
        <ScreenFailure error={failure.error} onRetry={() => void failure.retry()} />
      ) : null}

      {sources === undefined || sourceLimit.pending || failure ? (
        failure ? null : (
          <CardGrid>
            {[0, 1, 2].map((key) => (
              <Card key={key}>
                <Skeleton height="120px" />
              </Card>
            ))}
          </CardGrid>
        )
      ) : sources.length === 0 ? (
        // The production truth until the first live Source ships.
        // Stated, rather than rendered as a blank grid.
        <p className={styles.sectionSummary}>{copy.sourceNew.empty}</p>
      ) : (
        <>
          <input
            type="search"
            className={styles.fieldControl}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={copy.sourceNew.searchPlaceholder}
            aria-label={copy.sourceNew.searchLabel}
          />
          {shown.length === 0 ? <p className={styles.sectionSummary}>{copy.sourceNew.noMatch(query.trim())}</p> : null}
          {/* Verified first, then the experimental ones under their own heading. */}
          <CardGrid>
            {shown
              .filter((source) => !source.experimental)
              .map((source) => (
                <SourceCard key={source.source_type} source={source} added={added} limitReached={limitReached} />
              ))}
            <RequestCard sources={sources} prefill={shown.length === 0 ? query.trim() : ""} limitReached={limitReached} />
          </CardGrid>
          {shown.some((source) => source.experimental) ? (
            <section>
              <h2 className={styles.sectionTitle}>{copy.sourceNew.experimentalHeading}</h2>
              <CardGrid>
                {shown
                  .filter((source) => source.experimental)
                  .map((source) => (
                    <SourceCard key={source.source_type} source={source} added={added} limitReached={limitReached} />
                  ))}
              </CardGrid>
            </section>
          ) : null}
        </>
      )}
    </>
  );
}

function SourceCard({
  source,
  added,
  limitReached,
}: {
  readonly source: CatalogSourceWire;
  readonly added: readonly DashboardConnectionWire[];
  readonly limitReached: boolean;
}) {
  const Icon = sourceIconFor(source.source_type);
  const accounts = accountsAlreadyAdded(source.source_type, added);

  return (
    <Card data-footed>
      <div className={styles.cardTop}>
        <span className={cx(styles.iconTile, source.experimental && styles.iconTileMuted)} aria-hidden="true">
          <Icon className={styles.icon} />
        </span>
        <div className={styles.cardHeadings}>
          <p className={styles.cardName}>{source.display_name}</p>
          <p className={styles.cardAccount}>{source.blurb}</p>
          {source.experimental ? (
            <span className={styles.experimentalTag} title={copy.sourceNew.experimentalTip}>
              {copy.sourceNew.experimentalTag}
            </span>
          ) : null}
        </div>
      </div>

      {/* No read-or-write line on the card. */}

      {/* Counted here from the Connections this Vault already has. It ranks nothing. */}
      {accounts === 0 ? null : <p className={styles.cardFacts}>{copy.sourceNew.alreadyAdded(accounts)}</p>}

      <div className={cx(styles.sectionActions, styles.cardFoot)}>
        {source.available && limitReached ? (
          <Link to="/billing/pro" className={styles.headerAction} onClick={() => reportSourceClicked(source.source_type)}>{copy.sourceNew.connectWithPro}</Link>
        ) : source.available ? (
          // A `<Link>` and not a `<Button>`: this is a navigation to the screen that asks, and
          // nothing is created until a person presses the control that lives there. The click is
          // reported on the way, without waiting.
          <Link
            to="/sources/new/$sourceType"
            params={{ sourceType: source.source_type }}
            className={styles.headerAction}
            onClick={() => reportSourceClicked(source.source_type)}
          >
            {accounts === 0 ? copy.sourceNew.connect : copy.sourceNew.connectAnother}
          </Link>
        ) : (
          <p className={styles.cardLine}>
            {source.unavailable_reason === null
              ? // `available: false` with no reason is a server that changed shape. Say the smaller
                // true thing rather than guessing which of the two reasons it meant.
                copy.sourceNew.empty
              : copy.sourceNew.unavailable(source.unavailable_reason)}
          </p>
        )}
      </div>
    </Card>
  );
}

/**
 * **What can be connected comes first**. A card with no button — a
 * Source this version cannot add, or one this server has no client for — was interleaved with the
 * ones that work, so the first screen a new person saw could open on a dead end. The cards stay
 * (the catalog is also where demand for a Source shows), but after every one that can be added.
 * The sort is stable, so the server's order holds inside each group.
 */
function connectableFirst(sources: readonly CatalogSourceWire[]): readonly CatalogSourceWire[] {
  return [...sources].sort((a, b) => Number(b.available) - Number(a.available));
}

/** Trimmed, whitespace runs collapsed, lowercased — the server's fold, near enough for a match. */
const fold = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * *Missing a source?* — the last verified card. When the search matched
 * nothing the dialog opens with the query in the field. *Request* turns the dialog into *Request sent* with
 * one *OK*; reopening starts over. The send itself is fire-and-forget, so a failure is never shown.
 *
 * When the field names an entry, its `hint` shows in a callout. A `covered_by` that is a Source served
 * and available adds the *already syncs* sentence (unless a `hint` replaces it), a link there, and asks
 * why that is not enough — the note is then required, here only: the server takes the request either way.
 */
function RequestCard({ sources, prefill, limitReached }: { readonly sources: readonly CatalogSourceWire[]; readonly prefill: string; readonly limitReached: boolean }) {
  const [open, setOpen] = useState(false);
  const [requested, setRequested] = useState("");
  const [note, setNote] = useState("");
  const [sent, setSent] = useState(false);
  const served = new Set(sources.map((source) => source.source_type));
  const coverOf = (entry: (typeof REQUESTABLE_SOURCES)[number]) =>
    sources.find((source) => source.available && source.source_type === entry.covered_by);
  const typed = fold(requested);
  const named = REQUESTABLE_SOURCES.find((entry) => fold(entry.name) === typed || entry.slug === typed);
  const cover = named === undefined ? undefined : coverOf(named);
  const notice =
    named?.hint ?? (named === undefined || cover === undefined ? undefined : copy.sourceNew.request.covered(named.name, cover.display_name));

  return (
    <Card data-footed>
      <div className={styles.cardTop}>
        <span className={cx(styles.iconTile, styles.iconTileMuted)} aria-hidden="true">
          <SourceIcon className={styles.icon} />
        </span>
        <div className={styles.cardHeadings}>
          <p className={styles.cardName}>{copy.sourceNew.request.tileTitle}</p>
          <p className={styles.cardAccount}>{copy.sourceNew.request.tileLine}</p>
        </div>
      </div>
      <div className={cx(styles.sectionActions, styles.cardFoot)}>
        <Button
          onClick={() => {
            setRequested(prefill);
            setNote("");
            setSent(false);
            setOpen(true);
          }}
        >
          {copy.sourceNew.request.open}
        </Button>
      </div>

      {sent ? (
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title={copy.sourceNew.request.sentTitle}
          description={copy.sourceNew.request.sentLine}
          confirmLabel={copy.sourceNew.request.sentOk}
          onConfirm={() => undefined}
        />
      ) : (
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          keepOpenOnConfirm
          title={copy.sourceNew.request.title}
          description={copy.sourceNew.request.description}
          cancelLabel={copy.sourceNew.request.cancel}
          confirmLabel={copy.sourceNew.request.confirm}
          confirmDisabled={requested.trim() === "" || (cover !== undefined && note.trim() === "")}
          onConfirm={() => {
            requestSource({ requested, note: note.trim() || undefined });
            setSent(true);
          }}
        >
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="request-source">
              {copy.sourceNew.request.fieldLabel}
            </label>
            <SuggestField
              id="request-source"
              value={requested}
              onChange={setRequested}
              describedBy={notice === undefined ? undefined : "request-source-notice"}
              suggestions={REQUESTABLE_SOURCES.filter((entry) => !served.has(entry.slug)).map((entry) => ({
                name: entry.name,
                via: coverOf(entry)?.display_name,
              }))}
            />
            {notice === undefined ? null : (
              <div id="request-source-notice" role="status" className={styles.callout}>
                <p className={styles.calloutText}>{notice}</p>
                {cover === undefined ? null : limitReached ? (
                  <Link to="/billing/pro" className={styles.headerAction} onClick={() => reportSourceClicked(cover.source_type)}>{copy.sourceNew.connectWithPro}</Link>
                ) : (
                  <Link
                    to="/sources/new/$sourceType"
                    params={{ sourceType: cover.source_type }}
                    className={styles.headerAction}
                    onClick={() => reportSourceClicked(cover.source_type)}
                  >
                    {copy.sourceNew.request.connectCovered(cover.display_name)}
                  </Link>
                )}
              </div>
            )}
          </div>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="request-source-note">
              {cover === undefined ? copy.sourceNew.request.noteLabel : copy.sourceNew.request.coveredNoteLabel(cover.display_name)}
            </label>
            <p id="request-source-note-hint" className={styles.fieldHint}>
              {cover === undefined ? copy.sourceNew.request.noteHint : copy.sourceNew.request.coveredNoteHint}
            </p>
            <textarea
              id="request-source-note"
              aria-describedby="request-source-note-hint"
              className={cx(styles.fieldControl, styles.fieldControlFull)}
              rows={2}
              maxLength={500}
              required={cover !== undefined}
              aria-required={cover !== undefined}
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>
        </ConfirmDialog>
      )}
    </Card>
  );
}

/**
 * The *Source* field with its own suggestion list  — an ARIA combobox,
 * because the browser's `<datalist>` dropdown looked foreign. It opens on typing, never on focus — a
 * list popping up on focus reads as "pick one of these". Free text stays allowed: nothing matches,
 * and the one row offered is the person's own text. The first Escape closes the list;
 * `ConfirmDialog` leaves an expanded combobox that key, so the dialog stays open.
 */
function SuggestField({
  id,
  value,
  onChange,
  describedBy,
  suggestions,
}: {
  readonly id: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly describedBy: string | undefined;
  /** `via`: the display name of a served Source that already syncs this entry. */
  readonly suggestions: readonly { readonly name: string; readonly via: string | undefined }[];
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const query = value.trim().toLowerCase();
  // Substring match, the names that start with what was typed first (`sort` is stable).
  const matches = suggestions
    .filter(({ name }) => name.toLowerCase().includes(query))
    .sort((a, b) => Number(!a.name.toLowerCase().startsWith(query)) - Number(!b.name.toLowerCase().startsWith(query)));
  // No match: one row with the typed text, so it is plain any name is taken. Its value stays `value`.
  const ownText = matches.length === 0;
  const options = ownText ? [{ name: copy.sourceNew.request.useOwn(value.trim()), via: undefined }] : matches;
  const shown = open && query !== "";
  // The own-text row is highlighted from the start, so Enter takes it.
  const current = ownText ? 0 : active;
  const listId = `${id}-suggestions`;
  const optionId = (index: number) => `${id}-suggestion-${index}`;

  useEffect(() => {
    // `?.` twice: jsdom has no `scrollIntoView`.
    if (shown && active >= 0) document.getElementById(optionId(active))?.scrollIntoView?.({ block: "nearest" });
  });

  const pick = (name: string) => {
    onChange(name);
    setOpen(false);
    setActive(-1);
  };

  return (
    <div className={styles.suggest}>
      <input
        id={id}
        type="text"
        role="combobox"
        aria-expanded={shown}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-describedby={describedBy}
        aria-activedescendant={shown && current >= 0 ? optionId(current) : undefined}
        className={cx(styles.fieldControl, styles.fieldControlFull)}
        autoComplete="off"
        maxLength={100}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(event.target.value.trim() !== "");
          setActive(-1);
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (query === "") return;
            const step = event.key === "ArrowDown" ? 1 : -1;
            setOpen(true);
            setActive(shown ? Math.min(Math.max(active + step, 0), options.length - 1) : step === 1 ? 0 : options.length - 1);
          } else if (event.key === "Enter" && shown && current >= 0) {
            event.preventDefault();
            pick(ownText ? value : (matches[current]?.name ?? value));
          } else if (event.key === "Escape" && shown) {
            setOpen(false);
            setActive(-1);
          }
        }}
      />
      <ul id={listId} role="listbox" className={styles.suggestList} hidden={!shown}>
        {options.map(({ name, via }, index) => (
          <li
            key={name}
            id={optionId(index)}
            role="option"
            aria-selected={index === current}
            className={styles.suggestOption}
            // Keeps focus in the field, so `onBlur` does not close the list before the click lands.
            onMouseDown={(event) => event.preventDefault()}
            // Move, not enter: a list opening under a resting pointer must not steal the keyboard's row.
            onMouseMove={() => setActive(index)}
            onClick={() => pick(ownText ? value : name)}
          >
            {name}
            {via === undefined ? null : <span className={styles.suggestVia}>{copy.sourceNew.request.via(via)}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
