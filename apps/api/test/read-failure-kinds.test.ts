import { describe, expect, it } from "vitest";
import { SOURCE_OUTCOME_KINDS } from "../src/modules/ingestion/source-outcome.js";
import { READ_FAILURE_KINDS } from "../src/modules/vault/enumeration.js";

/**
 * `READ_FAILURE_KINDS` is a **copy** of the classifiers' vocabulary plus two words of our own,
 * kept as a literal so `vault/` does not import `ingestion/`. A copy drifts; this is what stops it.
 */
describe("the closed vocabulary of why a read failed", () => {
  it("is the classifiers' kinds plus exactly `internal` and `renewal`", () => {
    const ours = READ_FAILURE_KINDS.filter((kind) => !(SOURCE_OUTCOME_KINDS as readonly string[]).includes(kind));

    expect(ours).toEqual(["internal", "renewal"]);
    for (const kind of SOURCE_OUTCOME_KINDS) expect(READ_FAILURE_KINDS).toContain(kind);
  });

  it("has no duplicates — a label value that appears twice would be two series for one state", () => {
    expect(new Set(READ_FAILURE_KINDS).size).toBe(READ_FAILURE_KINDS.length);
  });
});
