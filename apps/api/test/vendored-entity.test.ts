import { describe, expect, it } from "vitest";
import { NotProviderDerived } from "../src/modules/ingestion/provider-object-id.js";
import {
  VENDORED_SIDECAR_KEY,
  VendoredEntityMalformed,
  vendoredBreadcrumbNames,
  vendoredDump,
  vendoredKind,
  vendoredSidecar,
  vendoredStableId,
  vendoredText,
  vendoredTimestamp,
} from "../src/modules/ingestion/vendored/vendored-entity.js";

/**
 * **Reading one vendored entity dump, and refusing the ones that are not one**.
 *
 * A dump arrives from a process running fifty-odd thousand lines of somebody else's Python, so
 * every reader here is a parser: what it cannot read becomes a named refusal, never an `undefined`
 * that reaches a Manifest identity. These are the pieces a plugin's Entity is built from, tested
 * without a fork, a worker or a provider — the fork-dependent half is
 * `vendored-request-path.test.ts`.
 */

const ISSUE = {
  entity_id: "issue-1",
  name: "Prove the boundary",
  updated_at: "2026-08-04T00:00:00Z",
  created_at: "2026-03-01T00:00:00Z",
  breadcrumbs: [
    { entity_id: "team-1", name: "Platform", entity_type: "LinearTeamEntity" },
    { entity_id: "proj-1", name: "Vault", entity_type: "LinearProjectEntity" },
  ],
  [VENDORED_SIDECAR_KEY]: {
    entityType: "LinearIssueEntity",
    fields: [
      { label: "Identifier", value: "PLA-7" },
      { label: "Title", value: "Prove the boundary" },
    ],
  },
};

describe("a dump is read as a record or refused as one", () => {
  it("reads a record", () => {
    expect(vendoredDump(ISSUE).entity_id).toBe("issue-1");
  });

  it("refuses everything that is not one", () => {
    for (const value of ["a string", 7, null, [1, 2], true]) {
      expect(() => vendoredDump(value)).toThrow(VendoredEntityMalformed);
    }
  });
});

describe("the sidecar this side computed", () => {
  it("carries the entity's class name and the vendor's own ordered fields", () => {
    expect(vendoredSidecar(vendoredDump(ISSUE))).toEqual({
      entityType: "LinearIssueEntity",
      fields: [
        { label: "Identifier", value: "PLA-7" },
        { label: "Title", value: "Prove the boundary" },
      ],
    });
  });

  it("refuses a dump with no sidecar rather than inventing a kind", () => {
    // ⚠ The `kind` of an Entity is a third of its Manifest identity, so a missing entity type is
    // not a field to default: a dump with no sidecar came from a worker that did not run this
    // ticket's code, and guessing would file every entity under one kind for ever.
    expect(() => vendoredSidecar(vendoredDump({ entity_id: "x" }))).toThrow(VendoredEntityMalformed);
    expect(() => vendoredSidecar(vendoredDump({ [VENDORED_SIDECAR_KEY]: { entityType: "" } }))).toThrow(
      VendoredEntityMalformed,
    );
  });

  it("degrades an absent or unreadable field list to none, and never to a failed read", () => {
    // ⚠ The asymmetry this module is built on: `entityType` is a third of a Manifest identity and
    // refuses; a field is a *line in a file*, and a read that failed over one would cost a person
    // every other file in the Connection. The vendor's own walk answers nothing for an entity with
    // no flagged field, so an empty list is also an ordinary answer.
    const sidecarOf = (fields: unknown) =>
      vendoredSidecar(vendoredDump({ [VENDORED_SIDECAR_KEY]: { entityType: "LinearTeamEntity", fields } })).fields;
    expect(sidecarOf(undefined)).toEqual([]);
    expect(sidecarOf("# Metadata")).toEqual([]);
    expect(sidecarOf([{ label: "Key", value: "PLA" }, { label: "", value: "x" }, { label: "N", value: 7 }, 9])).toEqual([
      { label: "Key", value: "PLA" },
    ]);
  });
});

describe("a stable id keeps every digit it arrived with", () => {
  it("takes the provider's own string", () => {
    expect(vendoredStableId("issue-1")).toBe("issue-1");
  });

  it("takes an int64 that crossed as a bigint, whole", () => {
    // ⚠ The reason `WorkerValue` has a `bigint` member at all [worker-protocol.ts]: a Discord or
    // Linear snowflake past 2^53 rounds through `JSON.parse`, and a rounded id is a different file
    // on every pulse — the Manifest deletes a row and writes a new one, for ever.
    expect(vendoredStableId(1234567890123456789n)).toBe("1234567890123456789");
    expect(vendoredStableId(9007199254740993n)).toBe("9007199254740993");
  });

  it("takes a safe integer and refuses one a double already rounded", () => {
    expect(vendoredStableId(42)).toBe("42");
    expect(() => vendoredStableId(1.5)).toThrow(VendoredEntityMalformed);
    expect(() => vendoredStableId(2 ** 60)).toThrow(VendoredEntityMalformed);
  });

  it("refuses an absent, empty or structured id — through the one door that judges ids", () => {
    // `requireProviderObjectId` is what the Exporter itself would say about the value, said here
    // instead, where the dump it came from can still be named.
    expect(() => vendoredStableId(null)).toThrow(NotProviderDerived);
    expect(() => vendoredStableId("  ")).toThrow(NotProviderDerived);
    expect(() => vendoredStableId({ id: "x" })).toThrow(NotProviderDerived);
  });
});

describe("the kind an entity class name means", () => {
  it("drops the Entity suffix and the Source's own name", () => {
    expect(vendoredKind("LinearIssueEntity", "linear")).toBe("issue");
    expect(vendoredKind("LinearAttachmentEntity", "linear")).toBe("attachment");
    // ⚠ The separators a catalog key uses do not appear in a Python class name, and two capitals in
    // a prefix are what the vendor's own *cut at the second capital* heuristic gets wrong for ever:
    // it would answer `hubcodefile` for the second of these.
    expect(vendoredKind("GoogleCalendarEventEntity", "google_calendar")).toBe("event");
    expect(vendoredKind("GitHubCodeFileEntity", "github")).toBe("codefile");
  });

  it("keeps the whole name when the Source's own is not on the front of it", () => {
    expect(vendoredKind("FileEntity", "linear")).toBe("file");
    expect(vendoredKind("Chunk", "linear")).toBe("chunk");
    // The prefix is matched, never assumed: a class that *is* only the Source's name keeps it,
    // because a kind of `""` is not a kind.
    expect(vendoredKind("LinearEntity", "linear")).toBe("linear");
  });

  it("refuses a name that would leave no kind at all", () => {
    expect(() => vendoredKind("Entity", "linear")).toThrow(VendoredEntityMalformed);
    expect(() => vendoredKind("", "linear")).toThrow(VendoredEntityMalformed);
  });
});

describe("the fields a canonical Entity reads off a dump", () => {
  it("reads a string field, and nothing else", () => {
    const dump = vendoredDump(ISSUE);
    expect(vendoredText(dump, "name")).toBe("Prove the boundary");
    expect(vendoredText(dump, "missing")).toBeUndefined();
    expect(vendoredText(vendoredDump({ n: 7 }), "n")).toBeUndefined();
  });

  it("reads a timestamp the vendor serialised, and answers undefined for one it cannot parse", () => {
    const dump = vendoredDump(ISSUE);
    expect(vendoredTimestamp(dump, "updated_at")?.toISOString()).toBe("2026-08-04T00:00:00.000Z");
    expect(vendoredTimestamp(dump, "absent")).toBeUndefined();
    // ⚠ `undefined` rather than a throw: `contentAt` is optional on the canonical Entity and a
    // month folder built from `Invalid Date` would be worse than no month folder.
    expect(vendoredTimestamp(vendoredDump({ at: "yesterday" }), "at")).toBeUndefined();
  });

  it("reads a timestamp with no offset as UTC, in whatever zone this process happens to run in", () => {
    // ⚠ `new Date("2026-09-14T10:02:00")` is *local* time by the ECMAScript grammar, so the same
    // naive timestamp — which several of the vendor's `from_api` constructors produce — would put a
    // different `moat8_updated_at` in a person's file on a laptop in Berlin and on a server in UTC. The date-only form is UTC even without this.
    const zone = process.env.TZ;
    try {
      for (const tz of ["UTC", "America/New_York", "Asia/Tokyo"]) {
        process.env.TZ = tz;
        expect(vendoredTimestamp(vendoredDump({ at: "2026-09-14T10:02:00" }), "at")?.toISOString()).toBe(
          "2026-09-14T10:02:00.000Z",
        );
        expect(vendoredTimestamp(vendoredDump({ at: "2026-09-14T10:02" }), "at")?.toISOString()).toBe(
          "2026-09-14T10:02:00.000Z",
        );
        expect(vendoredTimestamp(vendoredDump({ at: "2026-09-14" }), "at")?.toISOString()).toBe(
          "2026-09-14T00:00:00.000Z",
        );
        // An offset the vendor did serialise is still read as what it says.
        expect(vendoredTimestamp(vendoredDump({ at: "2026-09-14T10:02:00+02:00" }), "at")?.toISOString()).toBe(
          "2026-09-14T08:02:00.000Z",
        );
      }
    } finally {
      process.env.TZ = zone;
    }
  });

  it("reads the provider-side hierarchy as names", () => {
    expect(vendoredBreadcrumbNames(vendoredDump(ISSUE))).toEqual(["Platform", "Vault"]);
    expect(vendoredBreadcrumbNames(vendoredDump({}))).toEqual([]);
    expect(vendoredBreadcrumbNames(vendoredDump({ breadcrumbs: [{ entity_id: "x" }, { name: 7 }] }))).toEqual([]);
  });
});
