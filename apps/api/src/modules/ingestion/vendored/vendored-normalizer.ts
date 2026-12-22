import { sanitiseLeaf, sanitiseSegment, stableIdToken } from "../../export/path-rules.js";
import type { Normalizer, VaultFile } from "../../export/vault-file.js";
import type { Entity } from "../entity.js";
import type { ExtractorContext } from "../source-plugin.js";
import {
  type VendoredEntityDump,
  type VendoredField,
  vendoredBreadcrumbNames,
  vendoredDump,
  vendoredKind,
  vendoredSidecar,
  vendoredStableId,
  vendoredText,
  vendoredTimestamp,
  VendoredEntityMalformed,
} from "./vendored-entity.js";
import type { WorkerValue } from "./worker-protocol.js";
import { canonicalVendoredId, type VendoredIdentity } from "./vendored-identity.js";
import { fencedText, literalText } from "./vendored-text.js";
import type { VendoredArtifact } from "./vendored-artifacts.js";
import { MAX_DOWNLOADABLE_BYTES } from "../../vault/file-delivery.service.js";

/**
 * **One Normalizer for every vendored Source**.
 *
 * And none of the thirteen shipped Sources had a generic path **and** generic
 * content. The vendored Sources do, and for a reason that is theirs alone: their entities all
 * descend from one base class, and the field walk that says which of their fields carry prose is
 * the vendor's own, declared on the model and read on the far side of the wire
 * (`vendored.py`'s `_sidecar_fields`). So there is nothing per-Source left to render — only a
 * **table**: which field is a permalink, which field is the body of which kind, and what a title is.
 *
 * ⚠ **The shared pieces are copied, not extracted.** The front matter (`fathom/normalizer.ts`) and
 * the `<name>__<id>` account segment (`tldv/paths.ts`, `slack/paths.ts`) are already written out per
 * Source in this repository. This file copies them a fourth time rather than hoisting a helper for
 * four callers in one change  — the four are free to diverge, and a helper
 * that four Sources must agree on is a helper that stops one of them changing.
 *
 * ## What this module holds beside the Normalizer
 *
 * `vendoredConnectionIdentity` and its refusal, which are read by the *Extractor* rather than by the
 * Normalizer. They live here because they are the other half of one decision — where a vendored
 * object's file goes — and the account segment is the only reason an Extractor reads the Connection
 * at all. A third file for fifteen lines would separate the path from the two values that build it.
 *
 * ## What is Source knowledge and stays in the table
 *
 * `web_url_value` is Linear's word for a permalink and `url` is Notion's; a Notion page's body is
 * its `content`. Sniffing those across a dump is exactly the
 * guessing the canonical `Entity` exists to delete [`entity.ts`]. So they are **named**, once, beside
 * the Source that knows them.
 */

/** A `<readable>__<id>` pair, the Vault's one punctuation for both the account folder and the leaf. */
const NAME_ID_SEPARATOR = "__";

/** Legacy metadata, document and workbook-index placement uses Markdown. */
const LEAF_EXTENSION = ".md";

/** The provider-side hierarchy, as one line under the heading. */
const BREADCRUMB_SEPARATOR = " / ";

/**
 * **What one vendored Source supplies, and the whole of it**.
 *
 * A value rather than a class: adding a Source is a table, and a table that could contain a function
 * per kind would be a Normalizer wearing a table's clothes. The one function is `title`, because a
 * title genuinely is a rule — and the alternative is a second table keyed by kind saying which of
 * three shapes to use.
 */
export interface VendoredSourceTable {
  readonly identity?: VendoredIdentity;
  readonly safeText?: true;
  readonly bodyCandidates?: Readonly<Record<string, readonly { readonly field: string; readonly media: "plain" | "html"; readonly mediaField?: string }[]>>;
  readonly fieldMedia?: Readonly<Record<string, "plain" | "html">>;
  /** The catalog key, as the job carries it and as `moat8_source_type` prints it. */
  readonly sourceType: string;
  /**
   * **Which kinds land**, for a Source that yields more than it files. `undefined` is `linear`'s
   * answer and the honest default — *every* kind lands — because a list is a thing that can be
   * wrong, and a kind missing from it is a person's objects silently not arriving.
   *
   * A kind not named here never becomes an Entity at all: `vendoredEntity` answers `undefined` and
   * the Extractor skips the dump. It is refused *there* rather than in the Normalizer because a
   * Normalizer that produced no file would be refused by the Exporter [`exporter.ts` refusal 3] —
   * "this object is not ours to file" is a decision about the walk, not about a layout.
   */
  readonly kinds?: readonly string[];
  /** The first path segment. Separate from `sourceType`, as every Source's is [`config.ts`]. */
  readonly corpusSegment: string;
  /** The dump field carrying a permalink back to the object at the provider. */
  readonly permalinkField: string;
  /**
   * The dump field whose value is the object's **body**, per kind. A kind with no entry here ends at
   * the list, which is the honest rendering of an object that is not prose.
   */
  readonly bodyFields?: Readonly<Record<string, string>>;
  /**
   * The title, when the vendor's `name` is not it. `undefined` from this falls back to `name`, and
   * `name` itself falls back to the kind — a title builds a leaf, and an empty leaf is not a file.
   */
  readonly title?: (dump: VendoredEntityDump, kind: string) => string | undefined;
}

/** The typed pocket every vendored Normalizer reads. One shape, because one Normalizer reads it. */
export interface VendoredRaw {
  readonly artifact?: VendoredArtifact;
  readonly bodyMedia?: "plain" | "html";
  /**
   * The vendor's own class name — `LinearIssueEntity`, which the Entity's `kind` was derived from.
   * Kept so `raw` stays a faithful superset: it is the one thing a `model_dump` cannot carry, and a
   * Normalizer that one day has to tell two classes of one kind apart has it without re-reading.
   */
  readonly entityType: string;
  /** The ordered `{label, value}` the vendor's text builder would render. */
  readonly fields: readonly VendoredField[];
  /** Legacy dumps remain faithful; opted-in rows scrub deferred recipes, capabilities and local paths. */
  readonly dump: VendoredEntityDump;
  /**
   * The Connection's own frozen-at-connect name — the folder, not the card's title — copied from the
   * read context as tl;dv's Extractor copies it.
   */
  readonly connectionName: string;
  /** `connections.provider_account_id`, the id half of the account segment. */
  readonly providerAccountId: string;
}

/** Both halves of the account segment, as the Extractor read them off its context. */
export type VendoredConnectionIdentity = Pick<VendoredRaw, "connectionName" | "providerAccountId">;

/**
 * Raised when a read cannot say whose objects it is reading. `fatal` by every vendored classifier's
 * fallback, and deliberately so: the alternative is a folder called `undefined__undefined` that no
 * later read could move [`tldv/errors.ts`, `TldvConnectionUnidentified`, verbatim reasoning].
 */
export class VendoredConnectionUnidentified extends Error {
  constructor(connectionId: string, missing: string) {
    super(
      `connection ${connectionId} has no ${missing}, so this read cannot say whose objects it is reading — a ` +
        "vendored path is rooted at <source>/<connection name>__<provider account>/ and a read may not invent one",
    );
    this.name = "VendoredConnectionUnidentified";
  }
}

/**
 * **The account segment's two halves, or a read that fails**.
 *
 * `pathName` is `null` for a Connection whose Source does not put an account name into its paths,
 * but every vendored Source does, so its absence here is a defect rather than a state;
 * it is checked anyway, for the reason tl;dv checks it. `providerAccountId` genuinely is absent for
 * the one session whose job is to discover it [`source-plugin.ts`], and a vendored read is never
 * that session.
 */
export function vendoredConnectionIdentity(context: ExtractorContext<unknown>): VendoredConnectionIdentity {
  const providerAccountId = context.providerAccountId;
  if (providerAccountId === undefined || providerAccountId === "") {
    throw new VendoredConnectionUnidentified(context.connectionId, "provider account id");
  }
  const pathName = context.pathName;
  if (pathName === null || pathName === "") {
    throw new VendoredConnectionUnidentified(context.connectionId, "path name");
  }
  return { connectionName: pathName, providerAccountId };
}

/**
 * **One dump, as the canonical `Entity`**.
 *
 * - **`stableId`** — the vendor's `entity_id` *as it arrives*, whatever the Source spells it
 *   (such as Notion's dashed UUID). Irreversible once files
 *   exist, which is why nothing here reshapes it.
 * - **`kind`** — from the Python class name, the one thing a `model_dump` cannot carry.
 * - **`contentAt`** — `updated_at`, else `created_at`. *When the content is from.*
 * - **`body`** — the table's body field for this kind, and nothing else. The metadata section the
 *   text builder used to render is gone: it was a layout, and the layout is this file's.
 *
 * `undefined` for a kind the table does not land — see `VendoredSourceTable.kinds`. A dump is still
 * *read* before it is skipped, so a malformed one is a named refusal whichever kind it claims.
 */
export function vendoredEntity(
  value: WorkerValue,
  table: VendoredSourceTable,
  identity: VendoredConnectionIdentity,
): Entity<VendoredRaw> | undefined {
  const dump = vendoredDump(value);
  const sidecar = vendoredSidecar(dump);
  const fields = table.safeText ? sidecar.fields.filter((field) => !["local_path", "url", "contentBytes", "download_url", "raw_url"].includes(field.field ?? "")) : sidecar.fields.map(({ label, value }) => ({ label, value }));
  const kind = vendoredKind(sidecar.entityType, table.sourceType);
  if (table.kinds !== undefined && !table.kinds.includes(kind)) {
    if (table.safeText) throw new VendoredEntityMalformed("the emitted kind is outside the trusted Source table");
    return undefined;
  }
  if (table.safeText) for (const field of ["created_at", "updated_at"]) {
    const value = dump[field];
    if (value !== undefined && value !== null && (typeof value !== "string" || !validDate(value) || !vendoredTimestamp(dump, field))) throw new VendoredEntityMalformed("a present provider timestamp is malformed");
  }

  return {
    stableId: table.identity ? canonicalVendoredId(dump, kind, table.identity) : vendoredStableId(dump.entity_id),
    sourceType: table.sourceType,
    title: vendoredTitle(dump, table, kind),
    kind,
    contentAt: vendoredTimestamp(dump, "updated_at") ?? vendoredTimestamp(dump, "created_at"),
    breadcrumbs: vendoredBreadcrumbNames(dump),
    sourceUrl: table.safeText ? safePermalink(vendoredText(dump, table.permalinkField)) : vendoredText(dump, table.permalinkField),
    body: vendoredBody(dump, table, kind),
    raw: { entityType: sidecar.entityType, fields, dump: table.safeText ? safeDump(dump, table.permalinkField) : dump, ...identity, ...(selectedBody(dump, table, kind) ? { bodyMedia: selectedBody(dump, table, kind)!.media } : {}) },
  };
}

/** The Source's own rule, then the vendor's `name`, then the kind — never an empty leaf. */
function vendoredTitle(dump: VendoredEntityDump, table: VendoredSourceTable, kind: string): string {
  const titled = table.title?.(dump, kind);
  if (titled !== undefined && titled.trim() !== "") return titled;
  return vendoredText(dump, "name") ?? kind;
}

function vendoredBody(dump: VendoredEntityDump, table: VendoredSourceTable, kind: string): string | undefined {
  const selected = selectedBody(dump, table, kind);
  if (selected) return selected.text;
  const field = table.bodyFields?.[kind];
  return field === undefined ? undefined : vendoredText(dump, field);
}

function selectedBody(dump: VendoredEntityDump, table: VendoredSourceTable, kind: string): { text: string; media: "plain" | "html" } | undefined {
  for (const candidate of table.bodyCandidates?.[kind] ?? []) {
    const text = dump[candidate.field];
    if (table.safeText && text !== undefined && text !== null && typeof text !== "string") throw new VendoredEntityMalformed("a present body field is malformed");
    if (typeof text !== "string" || text.length === 0) continue;
    const discriminator = candidate.mediaField ? dump[candidate.mediaField] : undefined;
    if (candidate.mediaField && discriminator !== undefined && discriminator !== null && discriminator !== "html" && discriminator !== "text") throw new VendoredEntityMalformed("a present body media discriminator is malformed");
    const media = discriminator === "html" ? "html" : discriminator === "text" ? "plain" : candidate.media;
    return { text, media };
  }
  return undefined;
}

function validDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]! && Number(match[4] ?? 0) <= 23 && Number(match[5] ?? 0) <= 59 && Number(match[6] ?? 0) <= 59;
}

function safeDump(dump: VendoredEntityDump, permalinkField: string): VendoredEntityDump {
  const sanitize = (value: WorkerValue, sidecar = false): WorkerValue => {
    if (Array.isArray(value)) return value.filter((child) => !(child && typeof child === "object" && !Array.isArray(child) && ["local_path", "url", "contentBytes", "download_url", "raw_url"].includes(String(child.field)))).map((child) => sanitize(child));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => !["local_path", "@microsoft.graph.downloadUrl", "download_url", "raw_url", "contentBytes", "contentUrl", "content_url"].includes(key) && (key !== "url" || permalinkField === "url") && !(sidecar && key === "file")).map(([key, child]) => [key, sanitize(child, key === "moat8")]));
    return value;
  };
  return sanitize(dump) as VendoredEntityDump;
}

function safePermalink(value: string | undefined): string | undefined {
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || ["graph.microsoft.com", "api.box.com", "api.github.com", "api.bitbucket.org"].includes(url.hostname) || (url.hostname === "gitlab.com" && url.pathname.startsWith("/api/"))) return undefined;
    return value;
  } catch { return undefined; }
}

/**
 * **The Normalizer, built from a table**.
 *
 * ```
 * <source>/<Connection name>__<providerAccountId>/<kind>/<title>__<stableIdToken>.md
 * linear/Linear 1__6f0a…/issue/Prove the boundary__e3a1c7d2-….md
 * ```
 *
 * - **The account segment is forced**, and it is Slack's and tl;dv's shape. Two accounts' objects in
 *   one Vault would otherwise claim one path and fail on the Manifest's unique path index. The name
 *   half is the **Connection's own frozen-at-connect name** — set once from the same value that
 *   fills the card's account line, but never rewritten after. The card lives elsewhere; this is the
 *   folder.
 * - ⚠ **Consequence: a vendored Connection is never renamed.** No rename route exists; whoever
 *   builds one either refuses it for the Sources whose paths carry the name, or moves their files
 *   knowingly [`source-plugin.ts`, `ExtractorContext`'s read-context field for it].
 * - **The folder is the kind, unpluralised**, and **the path carries no date** — an English
 *   pluralisation rule gets a kind wrong the first time a Source yields one it has never heard of,
 *   and a month folder built from a last-edit date moves the file on every edit, for ever.
 */
export function vendoredNormalizer(table: VendoredSourceTable): Normalizer<VendoredRaw> {
  return (entity: Entity<VendoredRaw>): readonly VaultFile[] => {
    if (entity.raw.artifact?.kind === "refused") return [{ segments: entity.raw.artifact.storedPath?.split("/") ?? [...rootSegments(entity, table, entity.kind), `${entity.title}__${stableIdToken(entity.stableId)}.${entity.raw.artifact.ext ?? "md"}`], kind: entity.kind, unretrievable: entity.raw.artifact.refusal }];
    if (entity.raw.artifact?.kind === "csv") return [{ segments: [...rootSegments(entity, table, entity.kind), `${entity.title}__${stableIdToken(entity.stableId)}.csv`], kind: entity.kind, content: entity.raw.artifact.bytes }];
    if (entity.raw.artifact?.kind === "sheet") {
      const artifact = entity.raw.artifact;
      return [{ segments: [...rootSegments(entity, table, artifact.parentKind), `${artifact.name}__${stableIdToken(artifact.parentId)}`, `${entity.title}__${stableIdToken(entity.stableId)}.csv`], kind: entity.kind, content: artifact.bytes }];
    }
    const content = renderVendoredEntity(entity, table);
    if (table.safeText && Buffer.byteLength(content) > MAX_DOWNLOADABLE_BYTES) return [{ segments: [...rootSegments(entity, table, entity.kind), `${entity.title}__${stableIdToken(entity.stableId)}.md`], kind: entity.kind, unretrievable: { code: "too_large", detail: "the rendered file exceeds the Device delivery ceiling" } }];
    return [
    {
      segments: [
        table.corpusSegment,
        `${entity.raw.connectionName}${NAME_ID_SEPARATOR}${entity.raw.providerAccountId}`,
        entity.kind,
        // The leaf carries the id token because the Exporter *validates* it rather than appending
        // it — a Normalizer that ignored the rule fails the read [`path-rules.ts`, `exporter.ts`].
        `${entity.title}${NAME_ID_SEPARATOR}${stableIdToken(entity.stableId)}${LEAF_EXTENSION}`,
      ],
      content: new TextEncoder().encode(content),
      kind: entity.kind,
    },
  ];
  };
}

function rootSegments(entity: Entity<VendoredRaw>, table: VendoredSourceTable, kind: string): readonly string[] {
  return [table.corpusSegment, `${entity.raw.connectionName}${NAME_ID_SEPARATOR}${entity.raw.providerAccountId}`, kind];
}

/**
 * **The file, as a string. Pure: the same dump renders the same bytes, whenever**.
 *
 * ⚠ Determinism is not a nicety here. A vendored Source declares `alwaysFull`, so it writes no
 * `source_version` and change detection is `path ∨ content_hash` alone: one non-deterministic byte
 * would re-page every Device on every pulse, for ever, with nothing able to report it.
 */
export function renderVendoredEntity(entity: Entity<VendoredRaw>, table: VendoredSourceTable): string {
  const title = oneLine(entity.title);
  const blocks = [`# ${table.safeText ? literalText(title) : title}`, listBlock(entity, table), table.safeText && entity.body !== undefined ? fencedText(entity.body, entity.raw.bodyMedia === "html" ? "html" : "text") : bodyBlock(entity)].filter(
    (block): block is string => block !== undefined,
  );
  if (entity.raw.artifact?.kind === "markdown") blocks.push(entity.raw.artifact.text);
  if (entity.raw.artifact?.kind === "text") blocks.push(fencedText(entity.raw.artifact.text, entity.raw.artifact.media === "html" ? "html" : "text"));
  if (entity.raw.artifact?.kind === "book") {
    const artifact = entity.raw.artifact;
    const directory = sanitiseSegment(`${artifact.name}__${stableIdToken(entity.stableId)}`);
    const links = artifact.sheets.map((sheet) => {
      const leaf = sanitiseLeaf(`${sheet.title}__${stableIdToken(sheet.id)}.csv`, sheet.id);
      return `- [${literalText(sheet.title)}](${encodeURIComponent(directory)}/${encodeURIComponent(leaf)})`;
    });
    blocks.push(`## Current sheets\n\n${links.join("\n")}`);
  }
  return `${frontMatter(entity, table)}\n${blocks.join("\n\n")}\n`;
}

/**
 * **House keys, values JSON-quoted, absent keys dropped**. JSON strings are
 * valid YAML double-quoted scalars, so one call covers every escape (`gmail/normalizer.ts` argues
 * it). `moat8_kind` and `moat8_source_type` are bare, as Fathom's are: both are `[a-z0-9]` by
 * construction — a catalog key and a lowercased class name — and neither needs quoting to be read.
 */
function frontMatter(entity: Entity<VendoredRaw>, table: VendoredSourceTable): string {
  const lines = [
    "---",
    `moat8_kind: ${entity.kind}`,
    `moat8_source_type: ${table.sourceType}`,
    `moat8_source_object_id: ${quoted(entity.stableId)}`,
    `moat8_title: ${quoted(oneLine(entity.title))}`,
  ];
  if (entity.sourceUrl !== undefined) lines.push(`moat8_source_url: ${quoted(entity.sourceUrl)}`);
  if (entity.contentAt !== undefined) lines.push(`moat8_updated_at: ${quoted(entity.contentAt.toISOString())}`);
  lines.push("---");
  return lines.join("\n");
}

/**
 * **The bullet list: `Path` first, then the vendor's own fields, in the vendor's own order**.
 *
 * Three things are left out, and each is a thing the file already shows: the **body**, which is
 * printed below in full; **empty values**; and values **equal to the title**, which is the heading
 * and the leaf (the vendor flags the name field `embeddable`, so every entity has one).
 *
 * ⚠ The body is left out **by its value, not by its label** — the value is the one thing this side
 * and the worker cannot spell differently. Matching by label would mean copying the vendor's
 * `name.replace("_", " ").title()` onto this side of the wire, where it is *almost* right: Python
 * uppercases after a digit and a split on `_` does not, so a field named `field2name` would keep the
 * body in the list **and** print it below. A value is compared, never re-derived.
 *
 * The builder's own fixed `Source`/`Type`/`Name` header lines need no rule at all: they are not in
 * the field walk the sidecar carries [`vendored.py`, `_sidecar_fields`], so they cannot arrive here.
 */
function listBlock(entity: Entity<VendoredRaw>, table: VendoredSourceTable): string | undefined {
  const lines: string[] = [];
  if (entity.breadcrumbs.length > 0) {
    const path = entity.breadcrumbs.join(BREADCRUMB_SEPARATOR);
    lines.push(`- **Path:** ${table.safeText ? literalText(path) : path}`);
  }

  const already = new Set([oneLine(entity.title).trim(), ...(entity.body === undefined ? [] : [entity.body.trim()])]);

  for (const { label, value, field } of entity.raw.fields) {
    const written = oneLine(value).trim();
    if (written === "" || already.has(value.trim()) || already.has(written)) continue;
    const media = field ? table.fieldMedia?.[field] : undefined;
    if (table.safeText && media) lines.push(`**${literalText(label)}:**\n\n${fencedText(value, media === "html" ? "html" : "text")}`);
    else lines.push(`- **${table.safeText ? literalText(label) : label}:** ${table.safeText ? literalText(written) : written}`);
  }
  return lines.length === 0 ? undefined : lines.join("\n");
}

/**
 * The body field's value, as the vendor stored it — with leading blank lines and trailing whitespace
 * gone, which is what `fathom/normalizer.ts` and `tldv/normalizer.ts` do to theirs. It is not a
 * transform on a person's prose but on the **join**: the blocks below the heading are separated by
 * one blank line and the file ends with exactly one newline, and a body that arrived padded would
 * otherwise put a ragged gap in the middle of the file and two blank lines at the end of it.
 */
function bodyBlock(entity: Entity<VendoredRaw>): string | undefined {
  const body = entity.body?.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd() ?? "";
  return body === "" ? undefined : body;
}

/** A bullet is one line: a value with newlines in it would end the list half way down. */
function oneLine(value: string): string {
  return value.replace(/[ \t]*\r?\n\s*/g, " ");
}

function quoted(value: string): string {
  return JSON.stringify(value);
}
