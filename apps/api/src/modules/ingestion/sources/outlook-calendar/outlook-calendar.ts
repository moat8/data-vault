import { MICROSOFT_ADMIN_CONSENT_START_PATH } from "@moat8/contract";
import { type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import { GRAPH_API_HOST, OUTLOOK_BUDGET, graphAccount, outlookAuthKind } from "../microsoft-graph/graph-auth.js";
import { GraphApi } from "../microsoft-graph/graph-api.js";
import { outlookInstallGuide } from "../microsoft-graph/install.js";
import { classifyGraphError } from "../microsoft-graph/graph-errors.js";
import { OUTLOOK_CALENDAR_SOURCE_TYPE, outlookCalendarConfigSchema } from "./config.js";
import { outlookCalendarExtractor } from "./extractor.js";
import { outlookCalendarInstructions } from "./instructions.js";
import { normalizeOutlookEventEntity } from "./normalizer.js";
import type { OutlookSeriesRaw } from "./raw.js";
import { browseCalendars } from "./selection.js";

/**
 * **Outlook Calendar, native**: a census of every calendar's events, one
 * file per series (or single event). It replaces the Vendored Source that held this key — same key, same
 * account folder, a different client: ours, not the person's.
 *
 * Registered for everyone [`source-catalog.ts`]; without `MICROSOFT_SOURCE_*` it is `not_configured`.
 */

/** The plugin. A factory so tests build their own copy under another key. */
export function defineOutlookCalendarSource(): SourcePlugin<typeof outlookCalendarConfigSchema, OutlookSeriesRaw> {
  return defineSourcePlugin({
    sourceType: OUTLOOK_CALENDAR_SOURCE_TYPE,
    instructions: outlookCalendarInstructions,
    display: {
      name: "Outlook Calendar",
      blurb: "Your Outlook calendar events, saved as text files.",
      install: outlookInstallGuide("calendar"),
      accountNameInPaths: true,
      connectNote: {
        text: "Using a work account? Your Microsoft 365 administrator may need to approve Moat8 first. Send them this link.",
        copyablePath: MICROSOFT_ADMIN_CONSENT_START_PATH,
      },
    },
    authKind: outlookAuthKind("Calendars.Read"),
    configSchema: outlookCalendarConfigSchema,
    extractor: outlookCalendarExtractor(),
    normalizer: normalizeOutlookEventEntity,
    enumeration: { kind: "census" },
    prepare: "byObject",
    errorClassifier: classifyGraphError,
    budget: { [GRAPH_API_HOST]: OUTLOOK_BUDGET },
    providerAccount: graphAccount,
    selection: { browse: (session, nodeId, pageToken) => browseCalendars(new GraphApi(session), nodeId, pageToken) },
    minReadInterval: { floorMs: 1_800_000, passMultiple: 0 },
    /** The body pass is clock-bounded and resumes from the version diff, so no long lane. */
    longReads: false,
    /** Lifted by the owner on 11.11, before the live pass of the spec: a complete read deletes. */
    experimental: false,
  });
}

/** The registered plugin. `SourceCatalog` holds the only `register` call for it. */
export const outlookCalendarSource = defineOutlookCalendarSource();
