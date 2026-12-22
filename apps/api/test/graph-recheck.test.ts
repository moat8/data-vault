import { describe, expect, it, vi } from "vitest";
import type { CensusEntry } from "../src/modules/ingestion/source-plugin.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import { RECHECK_PER_PASS, RECHECK_UNASKED_VERSION, recheckStored } from "../src/modules/ingestion/sources/microsoft-graph/recheck.js";

/** **Stored objects a listing skipped are asked by id**. */

const KIND = "mail";
const id = (n: number) => `m${String(n).padStart(5, "0")}`;
const idsOf = (rows: readonly CensusEntry[]) => rows.map((r) => r.sourceObjectId).sort();

function setup(stored: readonly { id: string; version: string | null }[], pageSize = 1024) {
  const queries: { kinds?: readonly string[]; after?: string; limit: number }[] = [];
  const storedFilePage = async (q: { kinds?: readonly string[]; after?: string; limit: number }) => {
    queries.push(q);
    const from = q.after === undefined ? 0 : stored.findIndex((s) => s.id === q.after) + 1;
    const slice = stored.slice(from, from + pageSize);
    const last = slice[slice.length - 1];
    return {
      files: slice.map((s) => ({ sourceObjectId: s.id, kind: KIND, path: "p", contentHash: null, sourceVersion: s.version, unretrievableCode: null, sizeBytes: null })),
      next: from + pageSize < stored.length && last !== undefined ? last.id : undefined,
    };
  };
  const incomplete = vi.fn();
  const session = { connectionId: "conn-1", markIncomplete: incomplete } as unknown as SourceSession;
  return { storedFilePage: storedFilePage as never, session, incomplete, queries };
}

const alive = (sourceObjectId: string): CensusEntry => ({ sourceObjectId, kind: KIND, version: "fresh" });
const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: id(i), version: `v|${i}` }));

describe("recheckStored", () => {
  it("nothing absent asks nothing", async () => {
    const s = setup(many(3));
    const ask = vi.fn();
    const out = await recheckStored({ ...s, kind: KIND, named: new Set([id(0), id(1), id(2)]), ask });
    expect(out).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
  });

  it("three absent: the alive one is returned, the gone are not", async () => {
    const s = setup(many(3));
    const out = await recheckStored({ ...s, kind: KIND, named: new Set(), ask: async (x) => (x === id(1) ? alive(x) : undefined) });
    expect(out).toEqual([alive(id(1))]);
  });

  it("⚠ 150 absent, 140 gone and 10 alive spread over the order: all 150 are asked, exactly the 10 are returned, the pass is not incomplete", async () => {
    const s = setup(many(150));
    const living = new Set(Array.from({ length: 10 }, (_, i) => id(i * 15 + 7)));
    const ask = vi.fn(async (x: string) => (living.has(x) ? alive(x) : undefined));
    const out = await recheckStored({ ...s, kind: KIND, named: new Set(), ask });
    expect(ask).toHaveBeenCalledTimes(150);
    expect(idsOf(out)).toEqual([...living].sort());
    expect(s.incomplete).not.toHaveBeenCalled();
  });

  it("⚠ 1005 absent: the first 1000 by id are asked; the 5 not asked are returned with their stored versions", async () => {
    const s = setup(many(1005));
    const asked: string[] = [];
    const out = await recheckStored({ ...s, kind: KIND, named: new Set(), ask: async (x) => { asked.push(x); return undefined; } });
    expect(RECHECK_PER_PASS).toBe(1000);
    expect(asked).toEqual(many(1000).map((m) => m.id));
    expect(out).toEqual(many(1005).slice(1000).map((m) => ({ sourceObjectId: m.id, kind: KIND, version: m.version })));
    expect(s.incomplete).not.toHaveBeenCalled();
  });

  it("a not-asked row without a stored version is returned with a version no real one equals", async () => {
    const stored = [...many(RECHECK_PER_PASS), { id: "zzz", version: null }];
    const s = setup(stored);
    const out = await recheckStored({ ...s, kind: KIND, named: new Set(), ask: async () => undefined });
    expect(out).toEqual([{ sourceObjectId: "zzz", kind: KIND, version: RECHECK_UNASKED_VERSION }]);
    expect(RECHECK_UNASKED_VERSION).toBe("unasked");
  });

  it("⚠ an ask that answers keep: the row is returned with its stored version, as a not-asked one, and counts against the 1000", async () => {
    const s = setup(many(1001));
    const out = await recheckStored({ ...s, kind: KIND, named: new Set(), ask: async (x) => (x === id(0) ? "keep" : undefined) });
    expect(out).toEqual([
      { sourceObjectId: id(0), kind: KIND, version: "v|0" },
      { sourceObjectId: id(1000), kind: KIND, version: "v|1000" },
    ]);
  });

  it("⚠ an id the caller calls outside is neither asked nor returned, and does not count against the 1000", async () => {
    const s = setup(many(1003));
    const asked: string[] = [];
    const out = await recheckStored({
      ...s, kind: KIND, named: new Set(),
      outside: (x) => x === id(0) || x === id(1),
      ask: async (x) => { asked.push(x); return undefined; },
    });
    expect(asked).toHaveLength(1000);
    expect(asked).not.toContain(id(0));
    expect(asked[0]).toBe(id(2));
    // 1001 candidates remain once the 2 outside are set aside: only the last one waits, and the outside ones are not in the answer.
    expect(out).toEqual([{ sourceObjectId: id(1002), kind: KIND, version: "v|1002" }]);
  });

  it("stored ids are paged to the end and asked for the one kind", async () => {
    const s = setup(many(7), 3);
    const asked: string[] = [];
    await recheckStored({ ...s, kind: KIND, named: new Set(), ask: async (x) => { asked.push(x); return undefined; } });
    expect(s.queries.length).toBe(3);
    expect(s.queries.every((q) => q.kinds?.length === 1 && q.kinds[0] === KIND)).toBe(true);
    expect(asked).toEqual(many(7).map((m) => m.id));
  });

  it("a throwing ask throws", async () => {
    const s = setup(many(2));
    await expect(recheckStored({ ...s, kind: KIND, named: new Set(), ask: async () => { throw new Error("boom"); } })).rejects.toThrow("boom");
  });
});
