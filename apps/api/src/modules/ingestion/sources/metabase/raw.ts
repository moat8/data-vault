import type { Unretrievable } from "../../../vault/enumeration.js";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { METABASE_SOURCE_TYPE } from "./config.js";
import type { MetabaseCard, MetabaseDashboard } from "./metabase-api.js";

export type MetabaseRaw =
  | {
      readonly kind: "question";
      readonly origin: string;
      readonly collections: readonly string[];
      readonly card: MetabaseCard;
    }
  | {
      readonly kind: "question_result";
      readonly origin: string;
      readonly collections: readonly string[];
      readonly card: MetabaseCard;
      /** The export's bytes, or why Metabase would not hand them over: listed, never delivered. */
      readonly csv: Uint8Array | Unretrievable;
    }
  | {
      readonly kind: "dashboard";
      readonly origin: string;
      readonly collections: readonly string[];
      readonly dashboard: MetabaseDashboard;
    };

/** The one constructor of a Metabase Entity, shared by the walk, `fetchObject` and the goldens. */
export function metabaseEntity(raw: MetabaseRaw): Entity<MetabaseRaw> {
  const { item, route } = metabaseItem(raw);
  const updated = item.updated_at ? new Date(item.updated_at) : undefined;
  return {
    stableId: providerObjectId(String(item.id)),
    sourceType: METABASE_SOURCE_TYPE,
    title: item.name,
    kind: raw.kind,
    contentAt: updated && !Number.isNaN(updated.valueOf()) ? updated : undefined,
    breadcrumbs: raw.collections,
    sourceUrl: `${raw.origin}/${route}/${item.id}`,
    body: undefined,
    raw,
  };
}

/** The card or dashboard a raw object is about, and its route in Metabase's own URLs. */
export function metabaseItem(raw: MetabaseRaw):
  | { readonly item: MetabaseDashboard; readonly route: "dashboard" }
  | { readonly item: MetabaseCard; readonly route: "question" } {
  return raw.kind === "dashboard" ? { item: raw.dashboard, route: "dashboard" } : { item: raw.card, route: "question" };
}

/**
 * **The parameters a question cannot run without**: required, with no default, read from
 * the card's own `parameters` and its native query's template tags — one parameter per `id`, which
 * both sides share, and a default on either side lets it run. Named as a person sees them. A question
 * with any gets no CSV object: Metabase would answer the export with a 400.
 */
export function requiredParameters(card: MetabaseCard): readonly string[] {
  const byId = new Map<string, Loose[]>();
  for (const candidate of [...(card.parameters ?? []), ...templateTags(card.dataset_query)]) {
    if (!isLoose(candidate)) continue;
    const key = typeof candidate.id === "string" ? candidate.id : parameterName(candidate);
    byId.set(key, [...(byId.get(key) ?? []), candidate]);
  }
  const needed = [...byId.values()].filter((sides) => sides.some((side) => side.required === true) && !sides.some(hasDefault));
  return [...new Set(needed.map((sides) => parameterName(sides[0]!)))];
}

type Loose = Record<string, unknown>;

function isLoose(value: unknown): value is Loose {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Legacy `native["template-tags"]`, or each pMBQL stage's `"template-tags"` — an object by name, or (v0.63) a list. */
function templateTags(query: unknown): readonly unknown[] {
  if (!isLoose(query)) return [];
  const holders = [query.native, ...(Array.isArray(query.stages) ? query.stages : [])];
  return holders.flatMap((holder) => {
    const tags = isLoose(holder) ? holder["template-tags"] : undefined;
    if (Array.isArray(tags)) return tags;
    return isLoose(tags) ? Object.values(tags) : [];
  });
}

function hasDefault(parameter: Loose): boolean {
  const fallback = parameter.default;
  return fallback !== undefined && fallback !== null && !(Array.isArray(fallback) && fallback.length === 0);
}

function parameterName(parameter: Loose): string {
  for (const key of ["display-name", "name", "slug", "id"]) {
    const value = parameter[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "unnamed parameter";
}
