import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
import { GRAPH_FILES_BUDGET, graphReadOnlyAccount, graphReadOnlyAuth, graphReadOnlyInstall } from "../graph-readonly.js";

export const POWERPOINT: ExperimentalSourceRow = {
  sourceType: "powerpoint", runtimeSigned: true, deferredFiles: true,
  display: { name: "PowerPoint", blurb: "Presentations in your own default OneDrive.", install: graphReadOnlyInstall("PowerPoint", "Files.Read", "A presentation-filtered view of your own default drive, which overlaps OneDrive. PPTX is converted; legacy, macro and template variants are explicit content refusals.") },
  authKind: graphReadOnlyAuth("Files.Read"), budget: GRAPH_FILES_BUDGET, cadence: "6h",
  providerAccount: graphReadOnlyAccount,
  table: { identity: "graphDrive", safeText: true, kinds: ["presentation"], permalinkField: "web_url", bodyCandidates: { presentation: [{ field: "description", media: "plain" }] } },
};
