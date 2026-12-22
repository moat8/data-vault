import type { SourceSession } from "../../source-session.js";

export type AirtableJson = null | string | number | boolean | readonly AirtableJson[] | { readonly [key: string]: AirtableJson };
export interface AirtableUser { readonly id: string; readonly email?: string; readonly scopes?: readonly string[] }
export interface AirtableBase { readonly id: string; readonly name: string; readonly permissionLevel?: string }
export interface AirtableField { readonly id?: string; readonly name: string; readonly type: string; readonly description?: string; readonly options?: AirtableJson }
export interface AirtableTable {
  readonly id: string; readonly name: string; readonly description?: string; readonly primaryFieldId?: string;
  readonly fields: readonly AirtableField[];
  readonly viewCount: number;
}
export interface AirtableRecord { readonly id: string; readonly createdTime?: string; readonly fields: Readonly<Record<string, AirtableJson>> }
export interface AirtableComment {
  readonly id: string; readonly text: string; readonly createdTime?: string; readonly lastUpdatedTime?: string | null;
  readonly author?: { readonly id?: string; readonly email?: string; readonly name?: string };
}

/** No provider body/message is carried by these errors. */
export class AirtableResponseInvalid extends Error {
  constructor(part: string) { super(`Airtable returned an invalid ${part} response`); this.name = "AirtableResponseInvalid"; }
}
export class AirtableListingFailure extends Error {
  constructor(cause: unknown) { super("Airtable listing was incomplete", { cause }); this.name = "AirtableListingFailure"; }
}
export class AirtableReadLimit extends Error {
  constructor() { super("Airtable experimental read reached its time limit"); this.name = "AirtableReadLimit"; }
}

export const AIRTABLE_API_ORIGIN = "https://api.airtable.com";

/** Provider knowledge only: no token, socket, renewal, budget or independent retry policy. */
export class AirtableApi {
  constructor(readonly session: SourceSession, readonly origin = AIRTABLE_API_ORIGIN, readonly beforeRead: () => void = () => {}) {}

  async user(): Promise<AirtableUser> {
    const item = objectOf(await this.json("/v0/meta/whoami"), "user");
    return { id: idOf(item.id), email: optionalText(item.email), scopes: stringsOf(item.scopes) };
  }

  bases(): AsyncIterable<readonly AirtableBase[]> {
    return this.pages("/v0/meta/bases", "bases", undefined, (value) => {
      const item = objectOf(value, "base");
      return { id: idOf(item.id), name: textOf(item.name), permissionLevel: optionalText(item.permissionLevel) };
    });
  }

  async tables(base: string): Promise<readonly AirtableTable[]> {
    const body = objectOf(await this.json(`/v0/meta/bases/${encodeURIComponent(idOf(base))}/tables`), "schema");
    return arrayOf(body.tables, "tables").map((value) => {
      const item = objectOf(value, "table");
      const fields = arrayOf(item.fields, "fields").map((value): AirtableField => {
        const field = objectOf(value, "field");
        return {
          id: field.id === undefined ? undefined : idOf(field.id), name: textOf(field.name), type: textOf(field.type),
          description: optionalText(field.description), options: field.options as AirtableJson | undefined,
        };
      });
      return { id: idOf(item.id), name: textOf(item.name), description: optionalText(item.description), primaryFieldId: optionalText(item.primaryFieldId), fields, viewCount: item.views === undefined ? 0 : arrayOf(item.views, "views").length };
    });
  }

  records(base: string, table: string): AsyncIterable<readonly AirtableRecord[]> {
    return this.pages(`/v0/${encodeURIComponent(idOf(base))}/${encodeURIComponent(idOf(table))}`, "records", 100, (value) => {
      const item = objectOf(value, "record");
      return { id: idOf(item.id), createdTime: dateOf(item.createdTime), fields: objectOf(item.fields, "record fields") as Record<string, AirtableJson> };
    });
  }

  comments(base: string, table: string, record: string): AsyncIterable<readonly AirtableComment[]> {
    return this.pages(`/v0/${encodeURIComponent(idOf(base))}/${encodeURIComponent(idOf(table))}/${encodeURIComponent(idOf(record))}/comments`, "comments", 100, (value) => {
      const item = objectOf(value, "comment");
      const author = item.author == null ? undefined : objectOf(item.author, "comment author");
      return {
        id: idOf(item.id), text: textOf(item.text, true), createdTime: dateOf(item.createdTime), lastUpdatedTime: dateOf(item.lastUpdatedTime),
        author: author === undefined ? undefined : { id: optionalText(author.id), email: optionalText(author.email), name: optionalText(author.name) },
      };
    });
  }

  private async *pages<T>(path: string, key: string, pageSize: number | undefined, decode: (value: unknown) => T): AsyncGenerator<readonly T[]> {
    const seen = new Set<string>();
    let offset: string | undefined;
    for (;;) {
      const url = new URL(path, this.origin);
      if (pageSize !== undefined) url.searchParams.set("pageSize", String(pageSize));
      if (offset !== undefined) url.searchParams.set("offset", offset);
      let body: Record<string, unknown>;
      try {
        body = objectOf(await this.json(url.href), key);
        const items = arrayOf(body[key], key).map(decode);
        const next = body.offset;
        if (next != null && (typeof next !== "string" || next.length === 0 || next.length > 4096 || seen.has(next) || items.length === 0))
          throw new AirtableResponseInvalid("pagination");
        yield items;
        if (next == null) return;
        offset = next as string;
        seen.add(offset);
      } catch (error) { throw new AirtableListingFailure(error); }
    }
  }

  private async json(path: string): Promise<unknown> {
    this.beforeRead();
    const response = await this.session.http().send({ method: "GET", url: new URL(path, this.origin).href, headers: { accept: "application/json" } });
    try { return response.json(); } catch { throw new AirtableResponseInvalid("JSON"); }
  }
}

function objectOf(value: unknown, part: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new AirtableResponseInvalid(part);
  return value as Record<string, unknown>;
}
function arrayOf(value: unknown, part: string): unknown[] {
  if (!Array.isArray(value)) throw new AirtableResponseInvalid(part);
  return value;
}
function textOf(value: unknown, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.trim() === "")) throw new AirtableResponseInvalid("text");
  return value;
}
function optionalText(value: unknown): string | undefined {
  if (value == null) return undefined;
  return textOf(value, true);
}
function stringsOf(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  return arrayOf(value, "scopes").map((one) => textOf(one));
}
export function idOf(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new AirtableResponseInvalid("id");
  return value;
}
function dateOf(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string" || !Number.isFinite(new Date(value).getTime())) throw new AirtableResponseInvalid("date");
  return new Date(value).toISOString();
}
