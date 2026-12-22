import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
import { GRAPH_FILES_BUDGET, graphReadOnlyAccount, graphReadOnlyAuth, graphReadOnlyInstall } from "../graph-readonly.js";

export const ONEDRIVE: ExperimentalSourceRow = {
  sourceType: "onedrive", runtimeSigned: true, deferredFiles: true,
  display: { name: "OneDrive", blurb: "Files and folders in your own default OneDrive.", install: graphReadOnlyInstall("OneDrive", "Files.Read", "Reads your own default drive. Word and PowerPoint connections can contain the same files.") },
  authKind: graphReadOnlyAuth("Files.Read"), budget: GRAPH_FILES_BUDGET, cadence: "6h",
  providerAccount: graphReadOnlyAccount,
  table: { identity: "graphDrive", safeText: true, kinds: ["drive", "driveitem"], permalinkField: "web_url", bodyCandidates: { driveitem: [{ field: "description", media: "plain" }] } },
};
