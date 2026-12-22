import { describe, expect, it } from "vitest";
import {
  browseQueryOptions,
  catalogQueryOptions,
  connectionConfigQueryOptions,
  CONNECTIONS_QUERY_KEY,
} from "../src/dashboard/queries.js";

/**
 * **The six entries the connect path adds to the one data layer**.
 *
 * The mutations themselves are hooks and are exercised where they are used
 * (`test/disconnect.test.tsx` is the pattern); what is worth holding here are the two properties
 * that are *decisions* rather than code, and that a reviewer cannot see by reading one function:
 *
 * 1. **Everything about a Connection nests under one key**, so one invalidation after a write is
 *    one statement about one moment. A
 *    background timer on it spends somebody's Drive quota for a screen nobody is looking at.
 */

describe("everything about one Connection nests under the Sources key", () => {
  it("nests the configuration view", () => {
    expect(connectionConfigQueryOptions("c-1").queryKey.slice(0, 2)).toEqual([...CONNECTIONS_QUERY_KEY]);
  });

  it("nests a browse page, down to the node and the page it is a page of", () => {
    // The node id and the page token are *part of the key*: a lazy tree asks for one node's children
    // per call, so two nodes are two cache entries and not one entry that overwrites itself.
    const roots = browseQueryOptions("c-1", null, undefined).queryKey;
    const child = browseQueryOptions("c-1", "folder-a", undefined).queryKey;

    expect(roots.slice(0, 2)).toEqual([...CONNECTIONS_QUERY_KEY]);
    expect(roots).not.toEqual(child);
  });

  it("keeps a second Connection's pages out of the first one's cache", () => {
    expect(browseQueryOptions("c-1", null, undefined).queryKey).not.toEqual(
      browseQueryOptions("c-2", null, undefined).queryKey,
    );
  });
});

describe("no second poll [spec §6]", () => {
  it("leaves the catalog, the config view and the browse tree without an interval", () => {
    for (const options of [
      catalogQueryOptions(),
      connectionConfigQueryOptions("c-1"),
      browseQueryOptions("c-1", null, undefined),
    ]) {
      expect(options).not.toHaveProperty("refetchInterval");
    }
  });
});
