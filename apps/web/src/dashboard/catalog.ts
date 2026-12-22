import type {
  CatalogSourceWire,
  ConnectVia,
  DashboardConnectionWire,
  PairedAccountWire,
  SourceAdmissionWordsWire,
  SourcePairingWordsWire,
} from "@moat8/contract";

/**
 * **What the catalog screens ask about a served catalog, as pure functions**.
 *
 * None decides anything the server owns. `available` is the **server's** answer, computed against this Vault's
 * Connections; what is here is only what a *sentence* needs — how many accounts to count, which
 * name to offer — and each would be a lie of omission if a screen computed it slightly differently
 * from its neighbour.
 *
 * A claim about somebody's data should be exercisable without a DOM.
 */

/**
 * How many accounts this Vault has already added for one Source.
 *
 * Counted in the browser because that is all it is worth: a second account is **never refused**, so
 * this number ranks nothing and gates nothing — the card says it and still offers *Connect another*.
 */
export function accountsAlreadyAdded(
  sourceType: string,
  connections: readonly DashboardConnectionWire[],
): number {
  return connections.filter((connection) => connection.source_type === sourceType).length;
}

/**
 * **The name a connect form offers when the account cannot name the Connection**  — `nameFor(N)` for the lowest N ≥ 1 that no Connection of this Source in
 * this Vault already carries as its exact name.
 *
 * Only this Source's Connections count: another Source's Connection called `Fathom 2` does not take
 * the name. A suggestion and nothing more — the person may type anything, and the server keeps no
 * uniqueness rule on names.
 */
export function nextFreeName(
  sourceType: string,
  connections: readonly Pick<DashboardConnectionWire, "source_type" | "account_label">[],
  nameFor: (n: number) => string,
): string {
  const taken = new Set(
    connections.filter((connection) => connection.source_type === sourceType).map((connection) => connection.account_label),
  );
  let n = 1;
  while (taken.has(nameFor(n))) n += 1;
  return nameFor(n);
}

/**
 * **Which repair a Source's own page offers on *Reconnect needed*, or `null` for none**.
 *
 * The answer is the Source's connect path, joined from the catalog on the source type — the sign-in
 * for `oauth_redirect`, a key field for `pasted_token` — and **never an AuthKind name**.
 * `null` for a Source the catalog does not list, or lists with no connect path: both repair routes
 * would refuse it, so there is nothing to offer.
 *
 * One function because two screens ask it: the card, whether to draw `Reconnect`, and the page, which
 * panel to draw. Asked separately, a card could offer a button towards a page with nothing on it.
 *
 * ⚠ **`null` for a row that says `repairable: false`, whatever its connect path**. A Source whose stored account is a fingerprint of the credential itself can
 * only be repaired by the very key that died: a fresh one is refused `different_account` by the
 * generic guard, so the repair would be a screen that cannot work, offered to the person who has
 * just made a new key. The route refuses it too; this is the half that never offers it.
 * {@link repairNoteOf} is deliberately not gated — the Source's own note is what is left to say.
 */
export function repairOf(sourceType: string, catalog: readonly CatalogSourceWire[]): ConnectVia | null {
  const row = catalog.find((source) => source.source_type === sourceType);
  if (row === undefined || !row.repairable) return null;
  return row.connect_via;
}

/**
 * **The Source's own sentence for what *reconnect needed* costs while it lasts, or `null`**
 *  — the catalog's `repair_note`, joined on the source
 * type like {@link repairOf}. The card draws it under its *reconnect needed* line and the repair panel
 * under its explainer; the words are the plugin's, never typed in `apps/web`.
 */
export function repairNoteOf(sourceType: string, catalog: readonly CatalogSourceWire[]): string | null {
  return catalog.find((source) => source.source_type === sourceType)?.repair_note ?? null;
}

/**
 * **What a disconnect of this Source may promise about the provider**.
 *
 * - `rereadable`: the catalog lists the Source with no `disconnect_note`, so the generic clauses are
 *   true — nothing changes inside the account, and connecting again downloads everything.
 * - `note`: the Source cannot be read again; its served note replaces both clauses.
 * - `unlisted`: the catalog answered and does not list the Source — one this build no longer has.
 *   Neither wording can be backed, so the screen says only what is true of every Source.
 *
 * It takes a catalog that **has answered**. While it has not, there is no wording at all and the
 * screen does not offer the disconnect: for a Source that cannot be read again the note is
 * the only warning that its archive goes too.
 *
 * Joined on the source type from the catalog, like {@link repairOf} — never on an AuthKind name, and
 * never with a provider word typed in `apps/web`.
 */
export type DisconnectWording =
  /**
   * `databaseLogin`: the Source is connected with a database login (`connect_via:
   * "direct_connection"`), so the dialog adds what is left on the customer's side — the role, and our
   * key's line on a bastion. Keyed on the connect path, never on a Source.
   */
  | { readonly kind: "rereadable"; readonly databaseLogin: boolean }
  | { readonly kind: "note"; readonly note: string }
  | { readonly kind: "unlisted" };

export function disconnectWordingOf(sourceType: string, catalog: readonly CatalogSourceWire[]): DisconnectWording {
  const source = catalog.find((candidate) => candidate.source_type === sourceType);
  if (source === undefined) return { kind: "unlisted" };
  return source.disconnect_note === null
    ? { kind: "rereadable", databaseLogin: source.connect_via === "direct_connection" }
    : { kind: "note", note: source.disconnect_note };
}

/**
 * **The Source's pairing panel's words, or `null` for a Source with nothing to pair**  — the catalog's `pairing`, joined on the source type like {@link repairOf}. The
 * bot's page draws the panel only when this is non-null, so the web client never learns which Source
 * pairs, nor a word of what it says.
 */
export function pairingWordsOf(sourceType: string, catalog: readonly CatalogSourceWire[]): SourcePairingWordsWire | null {
  return catalog.find((source) => source.source_type === sourceType)?.pairing ?? null;
}

/**
 * **The linked line, from the served template** — the paired account's name and username, and the date
 * the page formats from `paired_at`, put where `{name}`, `{username}` and `{paired_at}` stand. The
 * template without the username is used when the account has none.
 */
export function linkedLine(words: SourcePairingWordsWire, account: PairedAccountWire, since: string): string {
  const template = account.username === null ? words.linked_without_username : words.linked;
  const values: Record<string, string> = { name: account.name, username: account.username ?? "", paired_at: since };
  // One pass, so a name that happens to contain `{username}` is shown as written.
  return template.replace(/\{(name|username|paired_at)\}/g, (_whole, key: string) => values[key] ?? "");
}

/**
 * **The Source's group-list words, or `null` for a Source with no group list**  — the catalog's `admissions`, joined on the source type like {@link pairingWordsOf}.
 * The bot's page draws the list only when this is non-null.
 */
export function admissionWordsOf(sourceType: string, catalog: readonly CatalogSourceWire[]): SourceAdmissionWordsWire | null {
  return catalog.find((source) => source.source_type === sourceType)?.admissions ?? null;
}

/** **The discarded line, from the served template** — the date the page formats put where `{date}` stands. */
export function discardedLine(words: SourceAdmissionWordsWire, date: string): string {
  return words.discarded.replace(/\{date\}/g, () => date);
}

/**
 * **The migrated line, from the served template**  — a group that
 * became a supergroup and stayed one row, the date the page formats put where `{date}` stands.
 */
export function migratedLine(words: SourceAdmissionWordsWire, date: string): string {
  return words.migrated.replace(/\{date\}/g, () => date);
}
