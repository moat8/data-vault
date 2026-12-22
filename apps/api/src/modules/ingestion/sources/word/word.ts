import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
import { GRAPH_FILES_BUDGET, graphReadOnlyAccount, graphReadOnlyAuth, graphReadOnlyInstall } from "../graph-readonly.js";

export const WORD: ExperimentalSourceRow = {
  sourceType: "word", runtimeSigned: true, deferredFiles: true,
  display: { name: "Word", blurb: "Word documents in your own default OneDrive.", install: graphReadOnlyInstall("Word", "Files.Read", "A Word-filtered view of your own default drive, which overlaps OneDrive. DOCX is converted; legacy, macro and template variants are explicit content refusals.") },
  authKind: graphReadOnlyAuth("Files.Read"), budget: GRAPH_FILES_BUDGET, cadence: "6h",
  providerAccount: graphReadOnlyAccount,
  table: { identity: "graphDrive", safeText: true, kinds: ["document"], permalinkField: "web_url", bodyCandidates: { document: [{ field: "description", media: "plain" }] } },
};
