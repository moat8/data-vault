import { z } from "zod";
import type { RequestBudgetDeclarations } from "../../request-budget.js";
import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";
import { defineSourcePlugin } from "../../source-plugin.js";
import { classifyZoomError } from "./errors.js";
import { zoomExtractor } from "./extractor.js";
import { normalizeZoomEntity } from "./normalizer.js";
import { ZOOM, ZOOM_DOWNLOAD_HOSTS } from "./zoom.js";
import { ZOOM_API_ORIGIN, ZoomApi } from "./zoom-api.js";

const zoomInstructions: SourceInstructions = {
  directory: "zoom",
  render: () => `# Zoom

${sourceInstructionsPreamble}
Paths relative to each \`<connection-name>__<zoom-user-id>/\` Connection directory:
- \`YYYY/MM/<topic>__<YYYY-MM-DD>_<meeting-uuid>.md\`: one file per meeting instance with a cloud recording; the date is the UTC start day.
Front matter carries the meeting id, Zoom user id, topic and UTC start/end; dates describe the meeting, not Sync. The body lists the cloud recording's file types and the transcript as \`[hh:mm:ss] **Speaker:** text\` lines, in parts when recording was stopped and resumed. Labels mark a recording without a transcript or one Zoom has not finished. Recording/media bytes are not exported; meetings without a cloud recording are absent.
`,
};

/**
 * **Zoom, native**: one file per meeting with a cloud recording, its transcript as text.
 * Same key, OAuth contract, identity and account folder as the experimental row it replaces. A complete census deletes a meeting Zoom no longer lists.
 *
 * Budget: the API lane at 2 a second against Zoom's Medium category (20 a second on Pro); the two
 * download hosts share a slower lane, since Zoom documents no limit for them.
 */
export function defineZoomSource(origin = ZOOM_API_ORIGIN, downloadHosts: readonly string[] = ZOOM_DOWNLOAD_HOSTS, now: () => number = Date.now) {
  const apiHost = new URL(origin).host;
  const budget: RequestBudgetDeclarations = {
    [apiHost]: { quota: "zoom", capacity: 5, refillPerMinute: 120, costPerCall: 1 },
    ...Object.fromEntries(downloadHosts.map((host) => [host, { quota: "zoom-download", capacity: 5, refillPerMinute: 60, costPerCall: 1 }])),
  };
  return defineSourcePlugin({
    sourceType: ZOOM.sourceType,
    display: { ...ZOOM.display, accountNameInPaths: true },
    authKind: { ...ZOOM.authKind, apiHosts: [apiHost, ...downloadHosts] },
    configSchema: z.object({}),
    extractor: zoomExtractor(origin, now),
    normalizer: normalizeZoomEntity,
    enumeration: { kind: "census" },
    prepare: "byObject",
    errorClassifier: classifyZoomError,
    budget,
    providerAccount: async (session) => {
      const user = await new ZoomApi(session, origin).me();
      return { account: user.id, credentialOwner: null, accountName: user.email ?? null };
    },
    selection: null,
    minReadInterval: { floorMs: 6 * 60 * 60 * 1000, passMultiple: 0 },
    longReads: false,
    experimental: false,
    instructions: zoomInstructions,
  });
}

export const zoomSource = defineZoomSource();
