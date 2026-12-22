import {z} from "zod";
import {defineSourcePlugin} from "../../source-plugin.js";
import {TEAMS} from "./teams.js";
import {TEAMS_API_ORIGIN} from "./teams-api.js";
import {teamsExtractor} from "./extractor.js";
import {classifyTeamsError} from "./errors.js";
import {normalizeTeamsEntity} from "./normalizer.js";

/** Teams on the native reader. A complete read deletes what Teams no longer lists. */
export function defineTeamsSource(origin = TEAMS_API_ORIGIN) {
  return defineSourcePlugin({
    sourceType: TEAMS.sourceType, display: {...TEAMS.display, accountNameInPaths: true},
    authKind: {...TEAMS.authKind, apiHosts: [new URL(origin).host]}, providerAccount: TEAMS.providerAccount,
    configSchema: z.object({}), extractor: teamsExtractor(origin), normalizer: normalizeTeamsEntity,
    enumeration: {kind: "alwaysFull"}, prepare: "wholeConnection", errorClassifier: classifyTeamsError,
    budget: {[new URL(origin).host]: {quota: "teams", capacity: 5, refillPerMinute: 60, costPerCall: 1}},
    selection: null, minReadInterval: {floorMs: 6 * 60 * 60 * 1000, passMultiple: 0}, longReads: false, experimental: false,
  });
}
export const teamsSource = defineTeamsSource();
