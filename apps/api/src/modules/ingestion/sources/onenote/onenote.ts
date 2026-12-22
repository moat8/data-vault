import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
import { graphReadOnlyAccount, graphReadOnlyAuth, graphReadOnlyInstall } from "../graph-readonly.js";

export const ONENOTE: ExperimentalSourceRow = {
  sourceType: "onenote", runtimeSigned: true, deferredFiles: true,
  display: { name: "OneNote", blurb: "Notebooks, nested section groups and page text.", install: graphReadOnlyInstall("OneNote", "Notes.Read", "Reads notebooks, sections and pages. HTML is saved as inert text; embedded resources are outside this connection's content.") },
  authKind: graphReadOnlyAuth("Notes.Read"), cadence: "6h",
  budget: { "graph.microsoft.com": { quota: "graph-onenote", capacity: 1, refillPerMinute: 5, costPerCall: 1, maxInFlight: 1 } },
  providerAccount: graphReadOnlyAccount,
  table: { identity: "onenote", safeText: true, kinds: ["notebook", "sectiongroup", "section", "pagefile"], permalinkField: "web_url" },
};
