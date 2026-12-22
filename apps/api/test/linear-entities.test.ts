import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { NotProviderDerived } from "../src/modules/ingestion/provider-object-id.js";
import type { ExtractorContext } from "../src/modules/ingestion/source-plugin.js";
import { LINEAR_TABLE, type LinearConfig } from "../src/modules/ingestion/sources/linear/config.js";
import { VENDORED_SIDECAR_KEY, VendoredEntityMalformed } from "../src/modules/ingestion/vendored/vendored-entity.js";
import {
  type VendoredRaw,
  type VendoredSourceTable,
  VendoredConnectionUnidentified,
  vendoredConnectionIdentity,
  vendoredEntity,
  vendoredNormalizer,
} from "../src/modules/ingestion/vendored/vendored-normalizer.js";
import type { WorkerValue } from "../src/modules/ingestion/vendored/worker-protocol.js";
import { expectGoldenFile, type GoldenSource } from "./support/golden.js";
import {
  LINEAR_COMMENT_DUMP,
  LINEAR_ISSUE_DUMP,
  LINEAR_PROJECT_DUMP,
  LINEAR_TEAM_DUMP,
} from "./support/linear-dumps.js";

/**
 * **A vendored dump becomes a canonical Entity and a file, through the one Normalizer every
 * vendored Source shares**.
 *
 * The dumps are the fork's own (`support/linear-dumps.ts`), so this file asserts the whole mapping
 * with no fork, no worker and no provider, and `vendored-request-path.test.ts` asserts that a real
 * worker still yields the shape they were taken from.
 *
 * ⚠ *Normalizable* is checked through the real `Exporter` and the golden harness rather than by
 * reading the Normalizer's return value: the Exporter is what refuses an id that is not
 * provider-derived, a leaf that does not carry it, an empty result and two files of one kind.
 */

const IDENTITY = { connectionName: "Linear 1", providerAccountId: "f47ac10b-58cc-4372-a567-0e02b2c3d479" };

const LINEAR: GoldenSource<VendoredRaw> = {
  sourceType: "linear",
  normalizer: vendoredNormalizer(LINEAR_TABLE),
  enumeration: { kind: "alwaysFull" },
};

/** `linear` names no `kinds`, so every dump lands; a `undefined` here is a test that went wrong. */
const entityOf = (dump: WorkerValue, table: VendoredSourceTable = LINEAR_TABLE) => {
  const entity = vendoredEntity(dump, table, IDENTITY);
  if (entity === undefined) throw new Error("the table did not land this dump's kind");
  return entity;
};

describe("one dump, as the canonical Entity", () => {
  const entity = entityOf(LINEAR_ISSUE_DUMP);

  it("takes its identity from the provider and its kind from the vendor's class", () => {
    expect(entity.stableId).toBe("e3a1c7d2-5b64-4f08-9a11-77c2d0e4b931");
    expect(entity.sourceType).toBe("linear");
    expect(entity.kind).toBe("issue");
    expect(entity.title).toBe("Prove the boundary");
  });

  it("dates the content by its last edit, not by when we read it", () => {
    expect(entity.contentAt?.toISOString()).toBe("2026-08-04T11:47:31.000Z");
  });

  it("carries the provider-side hierarchy and the permalink", () => {
    expect(entity.breadcrumbs).toEqual(["Platform", "Vendored Sources"]);
    expect(entity.sourceUrl).toBe("https://linear.app/issue/PLA-7");
  });

  it("takes its body from the field the table names, and from nothing else", () => {
    // The vendor's rendered metadata section is gone: it was a layout, and the layout is the
    // Vendored Normalizer's.
    expect(entity.body).toBe(LINEAR_ISSUE_DUMP.description);
    // A kind the table gives no body field ends at the list.
    expect(entityOf(LINEAR_TEAM_DUMP).body).toBeUndefined();
  });

  it("keeps the whole dump and the Connection's own halves in its raw pocket", () => {
    expect(entity.raw.dump).toBe(LINEAR_ISSUE_DUMP);
    expect(entity.raw.entityType).toBe("LinearIssueEntity");
    expect(entity.raw.fields[0]).toEqual({ label: "Identifier", value: "PLA-7" });
    expect(entity.raw.connectionName).toBe("Linear 1");
    expect(entity.raw.providerAccountId).toBe("f47ac10b-58cc-4372-a567-0e02b2c3d479");
  });

  it("falls back to the kind for a title, rather than to an empty leaf", () => {
    const nameless = entityOf({ entity_id: "team-9", [VENDORED_SIDECAR_KEY]: { entityType: "LinearTeamEntity" } });
    expect(nameless.title).toBe("team");
    expect(nameless.contentAt).toBeUndefined();
    expect(nameless.raw.fields).toEqual([]);
  });

  it("is not built at all for a kind the table does not land", () => {
    // ⚠ Skipped in the *Extractor*, before an Entity exists: a Normalizer that produced no file
    // would be refused by the Exporter, and "this object is not ours to file" is a decision about
    // the walk.
    const narrowed: VendoredSourceTable = { ...LINEAR_TABLE, kinds: ["issue"] };
    expect(vendoredEntity(LINEAR_ISSUE_DUMP, narrowed, IDENTITY)?.kind).toBe("issue");
    expect(vendoredEntity(LINEAR_TEAM_DUMP, narrowed, IDENTITY)).toBeUndefined();
    // A malformed dump is still a named refusal, whichever kind it claims.
    expect(() => vendoredEntity({ entity_id: "x" }, narrowed, IDENTITY)).toThrow(VendoredEntityMalformed);
  });

  it("refuses a dump it cannot identify rather than inventing an id or a kind", () => {
    expect(() => entityOf({ [VENDORED_SIDECAR_KEY]: { entityType: "LinearTeamEntity" } })).toThrow(NotProviderDerived);
    expect(() => entityOf({ entity_id: "x" })).toThrow(VendoredEntityMalformed);
  });
});

describe("the account segment's two halves", () => {
  const context = (over: Partial<ExtractorContext<LinearConfig>>): ExtractorContext<LinearConfig> =>
    ({
      config: {},
      connectionId: "conn-1",
      cursor: undefined,
      pathName: "Linear 1",
      mode: "full",
      providerAccountId: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
      ...over,
    }) as ExtractorContext<LinearConfig>;

  it("are read off the Connection, not off the provider", () => {
    expect(vendoredConnectionIdentity(context({}))).toEqual(IDENTITY);
  });

  it("fail the read rather than file a person's objects under a folder nobody could move", () => {
    expect(() => vendoredConnectionIdentity(context({ providerAccountId: undefined }))).toThrow(
      VendoredConnectionUnidentified,
    );
    expect(() => vendoredConnectionIdentity(context({ pathName: null }))).toThrow(VendoredConnectionUnidentified);
    expect(() => vendoredConnectionIdentity(context({ pathName: "" }))).toThrow(VendoredConnectionUnidentified);
  });
});

describe("the file it lands as", () => {
  const exporter = new Exporter();
  const exportOne = (dump: WorkerValue) => {
    const [exported] = exporter.export(entityOf(dump), LINEAR.normalizer);
    if (exported === undefined || exported.content === undefined) throw new Error("the Exporter produced no file");
    return { path: exported.object.path, text: new TextDecoder().decode(exported.content), object: exported.object };
  };

  it("is one markdown file under the Connection's own folder and the kind it belongs to", () => {
    const { path, object } = exportOne(LINEAR_ISSUE_DUMP);
    expect(path).toBe(
      "linear/Linear 1__f47ac10b-58cc-4372-a567-0e02b2c3d479/issue/Prove the boundary__e3a1c7d2-5b64-4f08-9a11-77c2d0e4b931.md",
    );
    expect(object.kind).toBe("issue");
    expect(object.sourceObjectId).toBe("e3a1c7d2-5b64-4f08-9a11-77c2d0e4b931");
  });

  it("leaves out a value equal to the title, and an empty one", () => {
    // `Title` is the vendor's own is_name field, so its value is the heading and the leaf already.
    const issue = exportOne(LINEAR_ISSUE_DUMP).text;
    expect(issue).toContain("# Prove the boundary");
    expect(issue).not.toContain("- **Title:**");

    // `Parent Name` is `""` on a team with no parent, and `Description` is `""` on this project.
    expect(exportOne(LINEAR_TEAM_DUMP).text).not.toContain("- **Parent Name:**");
    expect(exportOne(LINEAR_PROJECT_DUMP).text).not.toContain("- **Description:**");
  });

  it("prints the body once, below the list, and a kind with no body field ends at the list", () => {
    const issue = exportOne(LINEAR_ISSUE_DUMP).text;
    expect(issue).not.toContain("- **Description:**");
    expect(issue.endsWith("The worker holds no credential and opens no socket of its own.\n")).toBe(true);

    const team = exportOne(LINEAR_TEAM_DUMP).text;
    expect(team.endsWith("- **Description:** The runtime, the transport and the boundary.\n")).toBe(true);
  });

  it("writes an offset-less timestamp as UTC into the front matter, in any TZ", () => {
    // ⚠ The checklist's own case, asserted where a person would see it. Several of the vendor's
    // `from_api` constructors parse a provider's naive timestamp into a naive `datetime`, and
    // `model_dump(mode="json")` serialises it with no offset. Read as
    // local time, the same object's file would differ between a laptop and a server — and an
    // `alwaysFull` Source rewrites it on the next read, for ever.
    const naive = { ...LINEAR_ISSUE_DUMP, updated_at: "2026-09-14T10:02:00" };
    const zone = process.env.TZ;
    try {
      for (const tz of ["UTC", "America/New_York", "Asia/Tokyo"]) {
        process.env.TZ = tz;
        expect(exportOne(naive).text).toContain('moat8_updated_at: "2026-09-14T10:02:00.000Z"');
      }
    } finally {
      process.env.TZ = zone;
    }
  });

  it("renders the same bytes for the same dump, because nothing else could ever notice if it did not", () => {
    // ⚠ An `alwaysFull` Source writes no `source_version`, so change detection is
    // `path ∨ content_hash` alone: a non-deterministic byte would re-page every Device on every
    // pulse for ever, with nothing anywhere able to report it.
    expect(exportOne(LINEAR_ISSUE_DUMP).object.contentHash).toBe(exportOne(LINEAR_ISSUE_DUMP).object.contentHash);
  });

  it("gives two entities of different kinds two paths, and one identity each", () => {
    expect(exportOne(LINEAR_COMMENT_DUMP).object.kind).toBe("comment");
    expect(exportOne(LINEAR_COMMENT_DUMP).path).toContain("/comment/");
  });
});

/** One golden per kind `linear` yields. */
describe("the bytes a Device receives", () => {
  it.each([
    ["issue", LINEAR_ISSUE_DUMP],
    ["team", LINEAR_TEAM_DUMP],
    ["project", LINEAR_PROJECT_DUMP],
    ["comment", LINEAR_COMMENT_DUMP],
  ])("renders a %s as its committed golden file", (name, dump) => {
    expectGoldenFile(name, LINEAR, entityOf(dump));
  });
});
