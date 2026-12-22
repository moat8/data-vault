import type { Entity } from "../../entity.js";
import { ObjectReadFailure, READ_WIDE_OUTCOMES } from "../../source-outcome.js";
import { resumable, type Step } from "../../resumable.js";
import type { Extractor, ExtractorContext } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { AIRTABLE_API_ORIGIN, AirtableApi, AirtableReadLimit, type AirtableBase, type AirtableTable } from "./airtable-api.js";
import { classifyAirtableError } from "./errors.js";
import { airtableEntity, projectRecord, type AirtableRaw } from "./raw.js";

export function airtableExtractor(origin = AIRTABLE_API_ORIGIN, now: () => number = Date.now): Extractor<Record<string, never>, AirtableRaw> {
  return { enumerate: (session, context) => {
    const started = now();
    const api = new AirtableApi(session, origin, () => {
      // Keep the experimental wall-clock ceiling; a request already in flight is transport-bounded.
      if (now() - started >= 2 * 60 * 60 * 1000) throw new AirtableReadLimit();
    });
    return resumable(walk(session, context, api));
  } };
}

async function* walk(session: SourceSession, context: ExtractorContext<Record<string, never>>, api: AirtableApi): AsyncGenerator<Step<Entity<AirtableRaw>>, void> {
  // No fallback name/identity: these are the existing account folder, frozen at connect.
  if (!context.providerAccountId || !context.pathName) throw new Error("Airtable Connection has no bound account folder");
  const placement = { account: context.providerAccountId, connectionName: context.pathName };
  const user = await api.user();
  if (user.id !== placement.account) throw new Error("Airtable returned a different account");
  yield { kind: "entity", entity: airtableEntity({ ...placement, kind: "user", item: user }) };
  const seen = new Set<string>();
  for await (const bases of api.bases()) {
    for (const base of bases) {
      if (seen.has(`base:${base.id}`)) continue;
      seen.add(`base:${base.id}`);
      yield { kind: "entity", entity: airtableEntity({ ...placement, kind: "base", item: base }) };
      let tables: readonly AirtableTable[];
      try { tables = await api.tables(base.id); }
      catch (error) { yield failure(session, error); continue; }
      for (const table of tables) {
        if (seen.has(`table:${table.id}`)) { session.markIncomplete("Airtable returned a repeated table identity"); continue; }
        seen.add(`table:${table.id}`);
        yield { kind: "entity", entity: airtableEntity({ ...placement, kind: "table", item: table, base }) };
        yield* records(session, api, base, table, placement, seen);
      }
    }
  }
}

async function* records(session: SourceSession, api: AirtableApi, base: AirtableBase, table: AirtableTable, placement: { account: string; connectionName: string }, seen: Set<string>): AsyncGenerator<Step<Entity<AirtableRaw>>, void> {
  try {
    for await (const records of api.records(base.id, table.id)) {
      for (const record of records) {
        if (seen.has(`record:${record.id}`)) { session.markIncomplete("Airtable returned a repeated record identity"); continue; }
        seen.add(`record:${record.id}`);
        yield { kind: "entity", entity: airtableEntity({ ...placement, kind: "record", item: projectRecord(record, table), base, table }) };
        try {
          for await (const comments of api.comments(base.id, table.id, record.id)) {
            for (const comment of comments) {
              if (seen.has(`comment:${comment.id}`)) continue;
              seen.add(`comment:${comment.id}`);
              yield { kind: "entity", entity: airtableEntity({ ...placement, kind: "comment", item: comment, base, table, record: record.id }) };
            }
          }
        } catch (error) { yield failure(session, error); }
      }
    }
  } catch (error) { yield failure(session, error); }
}

function failure(session: SourceSession, error: unknown): Step<Entity<AirtableRaw>> {
  const outcome = classifyAirtableError(error);
  if (READ_WIDE_OUTCOMES.includes(outcome.kind)) throw error;
  session.markIncomplete("Airtable did not provide a complete container listing");
  return { kind: "skip", error: new ObjectReadFailure(error, "Airtable container") };
}
