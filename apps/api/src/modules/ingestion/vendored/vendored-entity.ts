import { type ProviderObjectId, requireProviderObjectId } from "../provider-object-id.js";
import type { WorkerValue } from "./worker-protocol.js";

/**
 * **Reading one vendored entity dump — the parsers a plugin builds a canonical `Entity` from**.
 *
 * What crosses the wire is *the whole entity dump*, a superset and never a projection, because the
 * question of how a vendored entity becomes files is deliberately still open [spec, Out of Scope].
 * That makes this file the opposite of a mapping layer: it holds no field names of any provider's,
 * decides nothing about a Vault's shape, and knows only what the vendor's **base** entity and our
 * own worker put in every dump.
 *
 * ⚠ **Every function here is a parser, never a caster.** The dump comes from a process running
 * fifty-odd thousand lines of somebody else's Python, so a missing field is a named refusal rather
 * than an `undefined` that reaches a Manifest identity. The asymmetry to keep: a value the canonical
 * `Entity` marks optional (`contentAt`, `breadcrumbs`) degrades to *absent*; a value it does not
 * (`stableId`, `kind`) refuses.
 *
 * ## Where the rest of a Source's mapping lives
 *
 * In `vendored-normalizer.ts`, which reads one **table** per Source — because the fields that vary
 * are the provider's, `web_url_value` being Linear's word and not the vendor's contract, and the
 * table is where a Source names its own. Nothing here is keyed by `sourceType`, and
 * nothing here should ever be.
 */

/**
 * **The one key our worker adds to a dump** — `MOAT8_SIDECAR_KEY` in
 * `python/moat8_source_worker/sources/vendored.py`, and the two must agree.
 *
 * It holds what a `model_dump` cannot: the entity's class name and the ordered fields the ported
 * text builder's own walk would render. Both are computed on the far side because both read the
 * *live* pydantic model — its `model_fields` and their flags — which the dump does not carry.
 */
export const VENDORED_SIDECAR_KEY = "moat8";

/** A vendored entity as it arrives: the vendor's own dump, plus our one key. */
export type VendoredEntityDump = { readonly [key: string]: WorkerValue };

/**
 * **One field the vendor's text builder would render**, their label and their formatting of the
 * value. Not the rendered section: a layout is the Normalizer's, and one
 * it would have to unpick is not a layout it can decide.
 */
export interface VendoredField {
  readonly field?: string;
  /** The vendor's own label — `due_date` → `Due Date` [`vendored.py`, `_sidecar_fields`]. */
  readonly label: string;
  /** The vendor's own `_format_value` of it — a `str()` for everything but a datetime. */
  readonly value: string;
}

/** What this side computed from the live entity object, beside the dump. */
export interface VendoredSidecar {
  /** The entity's Python class name — `LinearIssueEntity`. The only source of a canonical `kind`. */
  readonly entityType: string;
  /** The ordered fields, or `[]` where the vendor's own walk found none. */
  readonly fields: readonly VendoredField[];
}

/** Raised when a dump is not the shape a canonical Entity can be built from. */
export class VendoredEntityMalformed extends Error {
  constructor(reason: string) {
    super(`a vendored entity cannot be read: ${reason}`);
    this.name = "VendoredEntityMalformed";
  }
}

function isRecord(value: unknown): value is Record<string, WorkerValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One entity frame, as a record — or a named refusal. */
export function vendoredDump(value: unknown): VendoredEntityDump {
  if (!isRecord(value)) {
    throw new VendoredEntityMalformed(
      `the worker yielded ${value === null ? "null" : Array.isArray(value) ? "an array" : typeof value}, not an entity`,
    );
  }
  return value;
}

/**
 * The sidecar, or a refusal — never a default.
 *
 * ⚠ `entityType` is a third of a Manifest identity (`source_type`, `source_object_id`, `kind`), so
 * a dump without one is a worker that did not run this ticket's code and **not** a Source whose
 * entities have no kind. Defaulting it would file a whole Connection under one kind for ever, and
 * the repair would be a re-write of every path in it.
 */
export function vendoredSidecar(dump: VendoredEntityDump): VendoredSidecar {
  const sidecar = dump[VENDORED_SIDECAR_KEY];
  if (!isRecord(sidecar)) {
    throw new VendoredEntityMalformed(
      `it carries no ${VENDORED_SIDECAR_KEY} key — the worker that produced it does not run the two helpers ` +
        "ported out of the vendor's pipeline",
    );
  }
  const entityType = sidecar.entityType;
  if (typeof entityType !== "string" || entityType.trim() === "") {
    throw new VendoredEntityMalformed(`its ${VENDORED_SIDECAR_KEY}.entityType is ${JSON.stringify(entityType)}`);
  }
  return { entityType: entityType.trim(), fields: sidecarFields(sidecar.fields) };
}

/**
 * The fields, degraded rather than refused — the asymmetry this file's header states. A field the
 * canonical Entity never sees is a *line missing from a file*, and a read that failed over one would
 * cost a person every other file in the Connection. `entityType` refuses because it is a third of a
 * Manifest identity; this is not.
 */
function sidecarFields(value: WorkerValue | undefined): readonly VendoredField[] {
  if (!Array.isArray(value)) return [];
  const fields: VendoredField[] = [];
  for (const field of value) {
    if (!isRecord(field)) continue;
    const { label, value: written } = field;
    if (typeof label !== "string" || label.trim() === "" || typeof written !== "string") continue;
    fields.push({ label, value: written, ...(typeof field.field === "string" ? { field: field.field } : {}) });
  }
  return fields;
}

/**
 * **The provider's own id, with every digit it arrived with** [`provider-object-id.ts`,
 * `worker-protocol.ts`].
 *
 * ⚠ The `bigint` arm is the whole reason `WorkerValue` has one. Several tail providers key on int64
 * ids; `JSON.parse` rounds anything past 2^53, and a rounded `entity_id` is a *different file on
 * every pulse* — the Manifest deletes a row and writes a new one, for ever. `toString()` on a
 * `bigint` is exact by construction, and a `number` is accepted only where a `double` is provably
 * lossless.
 *
 * Everything else goes through `requireProviderObjectId`, which is the same judgement the Exporter
 * would pass on the value — made here, where the dump can still be named in the message.
 */
export function vendoredStableId(value: WorkerValue | undefined): ProviderObjectId {
  if (typeof value === "bigint") return requireProviderObjectId(value.toString());
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new VendoredEntityMalformed(
        `its id arrived as the number ${value}, which a double cannot hold exactly — an id read through a rounded ` +
          "double addresses a different object on every read",
      );
    }
    return requireProviderObjectId(value.toString());
  }
  return requireProviderObjectId(value);
}

/**
 * **What an entity *is*, from the class the vendor yielded** — `LinearIssueEntity` → `issue`.
 *
 * Drop the `Entity` suffix, drop the Source's own name from the front, lowercase what is left.
 *
 * ⚠ **It is a *Manifest identity* component, so the transform may never be "improved" once a Source
 * has read**: a different answer for the same class re-identifies every object of that kind in every
 * Vault. Which is why it is not the vendor's own display heuristic — *cut at the second capital* —
 * even though that is what their `_clean_entity_type_name` does. That rule is right for
 * `LinearIssue` and wrong the first time a class name carries two capitals in its prefix:
 * `GitHubCodeFileEntity` becomes `hubcodefile`, and it becomes it **permanently**. The Source's name
 * is a fact we already hold — the job is addressed by it — so the prefix is *matched* rather than
 * guessed, and a class name that does not carry it keeps all of itself.
 *
 * The vendor's `airweave_system_metadata.entity_type` is deliberately not used — it is filled by
 * the sync pipeline this fork deleted, so it is `null` on every dump we see.
 */
export function vendoredKind(entityType: string, sourceType: string): string {
  let name = entityType.trim();
  if (name.endsWith("Entity")) name = name.slice(0, -"Entity".length);

  // `google_calendar` names `GoogleCalendarEventEntity`, so the comparison ignores the separators a
  // catalog key uses and a Python class name cannot.
  const lowered = name.toLowerCase();
  const prefix = sourceType.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
  if (prefix !== "" && lowered.startsWith(prefix) && lowered.length > prefix.length) {
    return lowered.slice(prefix.length);
  }

  if (lowered === "") throw new VendoredEntityMalformed(`the entity class ${JSON.stringify(entityType)} names no kind`);
  return lowered;
}

/** A string field of the dump, or `undefined` — never a number stringified into a title. */
export function vendoredText(dump: VendoredEntityDump, field: string): string | undefined {
  const value = dump[field];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * ⚠ **An ISO-8601 date-time with no offset, which ECMAScript reads as *local* time.**
 *
 * `new Date("2026-09-14T10:02:00")` is 10:02 in whatever zone the process happens to run in — the
 * one place the ISO-8601 forms and the ECMAScript grammar disagree, and the date-only form
 * (`2026-09-14`) is UTC even there.
 */
const OFFSETLESS_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/**
 * A timestamp the vendor serialised, or `undefined`.
 *
 * `undefined` rather than a refusal, because `contentAt` is optional on the canonical Entity and a
 * month folder built from an `Invalid Date` is worse than no month folder at all.
 *
 * ⚠ **A timestamp with no offset is read as UTC**. Several of the
 * vendor's `from_api` constructors parse a provider's naive timestamp into a naive `datetime`, and
 * `model_dump(mode="json")` then serialises it with no offset. Read as local time — which is what
 * `Date` does — the same object would carry a different `moat8_updated_at` on a laptop in Berlin and
 * on a server in UTC, and the file would be rewritten the day the server moved. UTC is the only
 * reading that is the same everywhere; it is not a guess at what the provider meant, it is a refusal
 * to let *our* zone into a person's file.
 */
export function vendoredTimestamp(dump: VendoredEntityDump, field: string): Date | undefined {
  const value = vendoredText(dump, field);
  if (value === undefined) return undefined;
  const at = new Date(OFFSETLESS_DATE_TIME.test(value.trim()) ? `${value.trim()}Z` : value);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/**
 * The provider-side hierarchy, as names [`entity.ts`, `breadcrumbs`].
 *
 * The vendor's `Breadcrumb` carries an id, a name and an entity type; only the name is a thing a
 * person reads, and only the name is what the canonical Entity asks for. A breadcrumb with no
 * readable name is dropped rather than rendered as an id — a folder called `proj-1` helps nobody.
 */
export function vendoredBreadcrumbNames(dump: VendoredEntityDump): readonly string[] {
  const value = dump.breadcrumbs;
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const crumb of value) {
    if (!isRecord(crumb)) continue;
    const name = crumb.name;
    if (typeof name === "string" && name.trim() !== "") names.push(name);
  }
  return names;
}
