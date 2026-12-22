import { describe, expect, it } from "vitest";
import { jiraIssueVersion, jiraProjectVersion } from "../src/modules/ingestion/sources/jira/version.js";

/** **The census versions**  — compared for inequality only. */

describe("the issue version", () => {
  const base = ["2026-10-13T11:00:00.000+0000", "DEMO-128", "acme"] as const;

  it("moves when updated, key or site name moves, and only then", () => {
    const version = jiraIssueVersion(...base);
    expect(version).toBe("2026-10-13T11:00:00.000+0000|DEMO-128|acme");
    expect(jiraIssueVersion(...base)).toBe(version);
    expect(jiraIssueVersion("2026-10-13T11:00:01.000+0000", base[1], base[2])).not.toBe(version);
    expect(jiraIssueVersion(base[0], "DEMO-129", base[2])).not.toBe(version);
    expect(jiraIssueVersion(base[0], base[1], "globex")).not.toBe(version);
  });
});

describe("the project version", () => {
  const project = { name: "Moat8", key: "DEMO", description: "The product.", leadAccountId: "acc-ada", siteName: "acme" };

  it("is a digest that each of the five fields moves", () => {
    const version = jiraProjectVersion(project);
    expect(version).toMatch(/^[0-9a-f]{64}$/);
    expect(jiraProjectVersion({ ...project })).toBe(version);
    for (const change of [{ name: "Other" }, { key: "OTH" }, { description: "Else." }, { leadAccountId: "acc-bo" }, { siteName: "globex" }]) {
      expect(jiraProjectVersion({ ...project, ...change }), JSON.stringify(change)).not.toBe(version);
    }
  });

  it("tells a null description from an empty one, and a | inside a name from a field boundary", () => {
    expect(jiraProjectVersion({ ...project, description: null })).not.toBe(jiraProjectVersion({ ...project, description: "" }));
    expect(jiraProjectVersion({ ...project, leadAccountId: null })).not.toBe(jiraProjectVersion({ ...project, leadAccountId: "" }));
    expect(jiraProjectVersion({ ...project, name: "a|b", key: "c" })).not.toBe(jiraProjectVersion({ ...project, name: "a", key: "b|c" }));
  });
});
