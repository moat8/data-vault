import { expect, it } from "vitest";
import { SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import { airweaveBackendDir, beginForkRead, describeWithFork } from "./support/airweave-fork.js";
import { collectEntities } from "./support/vendored-worker.js";

/**
 * The worker job carries the selection, and a row's own adapter decides what it means**.
 *
 * Protocol 3 → 4's own parity is `vendored-worker-channel.test.ts`'s *"keeps the two halves of the
 * wire from drifting apart"*; this file is the mechanism the field exists for.
 *
 * A
 * fake Source of our own, driven by the real `_VendoredRun`, so what is under test is the mechanism
 * every real adapter will run through rather than a copy of it.
 */
const BACKEND = airweaveBackendDir() ?? "";
const SELECTION_PROBE_SOURCE = "vendored.selection-probe";

/** What the probe's one entity dump carries: `picked` is `_build_node_selections`'s own output. */
async function pickedBy(read: ReturnType<typeof beginForkRead>): Promise<unknown> {
  const [entity] = (await collectEntities(read)) as Array<Record<string, unknown>>;
  if (entity === undefined) throw new Error("the selection probe yielded nothing");
  return JSON.parse(entity.picked as string) as unknown;
}

describeWithFork("the choice reaching the worker", () => {
  it("reaches a test Source's generate_entities as the adapter's NodeSelectionData list", async () => {
    const read = beginForkRead(BACKEND, {
      source: SELECTION_PROBE_SOURCE,
      config: {},
      cursor: null,
      selection: ["site:acme", "project:roadmap"],
    });

    expect(await pickedBy(read)).toEqual([
      { source_node_id: "site:acme", node_type: "site", node_title: "acme", node_metadata: { value: "acme" } },
      { source_node_id: "project:roadmap", node_type: "project", node_title: "roadmap", node_metadata: { value: "roadmap" } },
    ]);
  });

  it("passes node_selections=None for an empty selection", async () => {
    const read = beginForkRead(BACKEND, { source: SELECTION_PROBE_SOURCE, config: {}, cursor: null, selection: [] });

    expect(await pickedBy(read)).toBeNull();
  });

  it("ends the read fatal on an id the adapter cannot parse, naming its shape and never the id", async () => {
    const badId = "not-a-parseable-id-at-all";
    const read = beginForkRead(BACKEND, { source: SELECTION_PROBE_SOURCE, config: {}, cursor: null, selection: [badId] });

    const failure = await collectEntities(read).then(
      () => undefined,
      (error: unknown) => error as SourceReadAborted,
    );

    expect(failure).toBeInstanceOf(SourceReadAborted);
    expect(failure?.outcome.kind).toBe("fatal");
    // The shape — how long the id is — and never the id's own characters.
    expect(failure?.outcome.reason).toContain(`${badId.length}-character`);
    expect(failure?.outcome.reason).not.toContain(badId);
  });
});
