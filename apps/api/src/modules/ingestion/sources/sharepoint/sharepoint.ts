import { z } from "zod";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
import { GRAPH_FILES_BUDGET, graphReadOnlyAccount, graphReadOnlyAuth, graphReadOnlyInstall } from "../graph-readonly.js";

const SITE_ID = /^[A-Za-z0-9.-]{1,253},[A-Za-z0-9_-]{1,128},[A-Za-z0-9_-]{1,128}$/;
export const SHAREPOINT_CONFIG = z.object({
  site_ids: z.string().min(1).max(51_399).refine((value) => {
    const ids = value.split(";").map((id) => id.trim());
    return ids.length <= 100 && new Set(ids).size === ids.length && ids.every((id) => SITE_ID.test(id));
  }, "Enter 1–100 unique Graph site IDs separated by semicolons.").describe("Graph site IDs, separated by semicolons (hostname,site-id,web-id)."),
});

export const SHAREPOINT: ExperimentalSourceRow = {
  sourceType: "sharepoint", runtimeSigned: true, deferredFiles: true, configSchema: SHAREPOINT_CONFIG,
  display: { name: "SharePoint", blurb: "Documents, lists and pages in the sites you specify.", install: graphReadOnlyInstall("SharePoint", "Sites.Read.All", "Enter 1–100 explicit Graph site IDs separated by semicolons; each ID contains commas. Reads documents, lists and detailed page text in those sites. Directory discovery and sensitivity-label filters are outside this connection's content.") },
  authKind: graphReadOnlyAuth("Sites.Read.All", "organizations"), budget: GRAPH_FILES_BUDGET, cadence: "6h",
  providerAccount: graphReadOnlyAccount,
  table: { identity: "sharepoint", safeText: true, kinds: ["site", "drive", "driveitem", "list", "listitem", "page"], permalinkField: "web_url",
    bodyCandidates: { site: [{ field: "description", media: "plain" }], drive: [{ field: "description", media: "plain" }], driveitem: [{ field: "description", media: "plain" }], list: [{ field: "description", media: "plain" }], page: [{ field: "content", media: "html" }] }, fieldMedia: { content: "html" } },
};
