import { describe, expect, it } from "vitest";
import { isReadOnlyGrant, oauthFlowOf } from "../src/modules/ingestion/auth-kind.js";
import { catalogEntryOf } from "../src/modules/ingestion/source-catalog.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import {
  LINEAR_SOURCE_TYPE,
  LinearAccountUnidentifiable,
  defineLinearSource,
} from "../src/modules/ingestion/sources/linear/linear.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import { type HttpRequest, MAX_RESPONSE_BYTES, ResponseTooLarge, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";

/**
 * **`linear` is an ordinary Source of the catalog**.
 *
 * Every assertion here is about the *declaration*: the thirteen slots, what the catalog serves for
 * it, and what a person is told. Nothing in this file starts a worker or reaches a fork — a read
 * through the real thing is `vendored-request-path.test.ts`, which skips without a checkout.
 *
 * ⚠ The property the whole file is written to defend is the one a reviewer cannot check by reading
 * a diff: **nothing in the catalog, on the wire or on the dashboard says this Source is vendored.**
 */

/** The fork location only matters to a read; every declaration below is a constant. */
const linear = defineLinearSource({ backendDir: "/nowhere/airweave/backend" });

/** A catalog with no OAuth client for anything, and no corpus conflict — a development boot. */
const nothingConfigured = {
  hasOauthClient: (): boolean => false,
  publicOrigin: undefined,
};
const linearConfigured = {
  hasOauthClient: (key: string): boolean => key === "linear",
  publicOrigin: undefined,
};

describe("the thirteen slots", () => {
  it("registers, which is where every check a type cannot make is made", () => {
    // `SourceRegistry.register` is the boot's own validation: the budget's four teeth,
    // the classifier's two probes, the config schema's shape. A plugin that passes here is a plugin
    // that boots.
    expect(() => new SourceRegistry().register(linear)).not.toThrow();
  });

  it("enumerates in full and prepares the whole Connection", () => {
    // ⚠ Not a compromise — the arm the port already has for a Source of this shape. The vendor offers a whole-corpus generator and no per-object fetch, and
    // `extractor.fetchObject` is required only by a census. Declaring `wholeConnection` is what
    // makes its absence a compile-time fact rather than an omission.
    expect(linear.enumeration).toEqual({ kind: "alwaysFull" });
    expect(linear.prepare).toBe("wholeConnection");
    expect("fetchObject" in linear.extractor).toBe(false);
    expect(typeof linear.extractor.enumerate).toBe("function");
  });

  it("offers no browse tree, and says so with a null rather than an omission", () => {
    expect(linear.selection).toBeNull();
  });

  it("declares a read-only grant, and the promise is derived rather than typed", () => {
    expect(isReadOnlyGrant(linear.authKind)).toBe(true);
  });

  it("budgets the one host it may reach, and only that host", () => {
    expect(Object.keys(linear.budget)).toEqual(["api.linear.app"]);
  });

  it("declares a fifteen-minute floor and no multiple — the fourteenth slot", () => {
    expect(linear.minReadInterval).toEqual({ floorMs: 900_000, passMultiple: 0 });
  });
});

describe("what a person is told about it", () => {
  it("names the provider and what lands, and never that it is vendored", () => {
    const said = `${linear.display.name} ${linear.display.blurb}`.toLowerCase();
    for (const word of ["vendor", "vendored", "airweave", "python", "worker", "experimental", "beta", "fork"]) {
      expect(said.includes(word), `the ${LINEAR_SOURCE_TYPE} display says "${word}"`).toBe(false);
    }
    expect(linear.display.name).toBe("Linear");
  });

  it("serves a catalog row that carries no trace of how it is implemented", () => {
    const entry = catalogEntryOf(linear, linearConfigured);
    expect(JSON.stringify(entry).toLowerCase()).not.toMatch(/vendor|airweave|python|worker/);
    expect(entry.sourceType).toBe(LINEAR_SOURCE_TYPE);
    expect(entry.available).toBe(true);
  });
});

describe("unconfigured means unavailable, never absent", () => {
  it("marks the row rather than hiding it", () => {
    // A Source whose OAuth client is not configured is **marked**, so
    // making `linear` supported later is a row in `OAUTH_CLIENT_CONFIG_KEYS` and two variables. A hidden Source would make a broken deploy look like a smaller product.
    const entry = catalogEntryOf(linear, nothingConfigured);
    expect(entry.available).toBe(false);
    expect(entry.unavailableReason).toBe("not_configured");
    expect(entry.sourceType).toBe(LINEAR_SOURCE_TYPE);
  });

  it("is unconfigured in this build, because no client is declared for it anywhere", () => {
    const flow = oauthFlowOf(linear.authKind);
    expect(flow?.oauthClient).toEqual({ from: "config", key: "linear" });
    // The catalog's `not_configured` is `OauthClientRegistry.find` answering `undefined`, and it
    // answers that for every key `OAUTH_CLIENT_CONFIG_KEYS` has no row for.
    expect(flow?.tokenEndpoint).toMatch(/^https:\/\//);
  });
});

describe("providerAccount — the viewer, named but not renumbered", () => {
  /**
   * ⚠ **Shaped from Linear's published GraphQL schema, not captured from a live account** — the same
   * provenance note `fake-linear.ts`'s header gives for why: no live workspace was reachable from
   * this environment. `id`, `name` and `email` are
   * exactly the three fields `{ viewer { id name email } }` asks of Linear's `User` type; every value
   * inside is invented.
   */
  const RECORDED_VIEWER_RESPONSE = {
    data: { viewer: { id: "b6b1a4c2-0000-4000-8000-000000000042", name: "Ada Invented", email: "ada@example.invalid" } },
  };

  const sessionAnswering = (body: unknown, seen: HttpRequest[] = []): SourceSession =>
    ({
      http: () => ({
        send: async (request: HttpRequest) => {
          seen.push(request);
          return toHttpResponse(200, { "content-type": "application/json" }, new TextEncoder().encode(JSON.stringify(body)));
        },
      }),
    }) as unknown as SourceSession;

  it("answers the viewer's id and their name, widening the query rather than adding a second one", async () => {
    const seen: HttpRequest[] = [];
    await expect(linear.providerAccount(sessionAnswering(RECORDED_VIEWER_RESPONSE, seen))).resolves.toEqual({
      account: "b6b1a4c2-0000-4000-8000-000000000042",
      credentialOwner: null,
      accountName: "Ada Invented",
    });
    expect(seen).toHaveLength(1);
    const body = JSON.parse((seen[0] as HttpRequest).body as string) as { query: string };
    expect(body.query).toBe("{ viewer { id name email } }");
  });

  it("still answers viewer.id as the account — the guard, the budget key and the path's id half don't move", async () => {
    const body = { data: { viewer: { id: RECORDED_VIEWER_RESPONSE.data.viewer.id, name: null, email: null } } };
    await expect(linear.providerAccount(sessionAnswering(body))).resolves.toMatchObject({
      account: RECORDED_VIEWER_RESPONSE.data.viewer.id,
    });
  });

  it("falls back to the address when Linear names no name", async () => {
    const body = { data: { viewer: { id: "user-2", name: null, email: "sam@example.invalid" } } };
    await expect(linear.providerAccount(sessionAnswering(body))).resolves.toMatchObject({ accountName: "sam@example.invalid" });
  });

  it("answers no name — not an empty string — when Linear gives neither", async () => {
    for (const viewer of [{ id: "user-3", name: null, email: null }, { id: "user-3", name: "", email: "" }, { id: "user-3", name: "  ", email: undefined }]) {
      await expect(
        linear.providerAccount(sessionAnswering({ data: { viewer } })),
        JSON.stringify(viewer),
      ).resolves.toMatchObject({ accountName: null });
    }
  });

  it("fails closed when the viewer names no id, and makes no path decision on the name alone", async () => {
    for (const body of [{ data: {} }, { data: { viewer: { id: "", name: "Someone" } } }, { data: { viewer: { id: 42 } } }]) {
      await expect(linear.providerAccount(sessionAnswering(body)), JSON.stringify(body)).rejects.toBeInstanceOf(
        LinearAccountUnidentifiable,
      );
    }
  });
});

describe("the classifier answers in the runtime's vocabulary", () => {
  it("names an oversized response unretrievable rather than fatal", () => {
    // The registry's own probe, re-run here because the message is what a person reads: `fatal`
    // would end every read of the Connection for ever over one object.
    expect(linear.errorClassifier(new ResponseTooLarge(MAX_RESPONSE_BYTES))).toEqual({
      kind: "unretrievable",
      reason: expect.any(String),
      code: "too_large",
    });
  });

  it("passes a worker's own named outcome through untouched", () => {
    // ⚠ The worker already speaks this vocabulary [`worker-protocol.ts`, `outcomeFromWire`], so a
    // second classification here would be a second opinion about a decision already made.
    const throttled = { kind: "throttled", reason: "Linear said 429", retryAfterMs: 5_000 } as const;
    expect(linear.errorClassifier(new SourceReadAborted(throttled))).toEqual(throttled);
  });

  it("answers fatal for something it has never seen", () => {
    expect(linear.errorClassifier(new Error("nobody knows"))).toMatchObject({ kind: "fatal" });
  });
});
