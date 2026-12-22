import { nextCursorOf, slackDayWindow, type SlackApi } from "./slack-api.js";
import { utcDayOf, utcDayStartMs } from "./horizon.js";

export interface SlackArchiveSlice {
  readonly channelId: string;
  readonly fromDay: string;
  readonly throughDay: string;
}

export interface SlackArchiveDiscovery {
  /** Absent only when the remaining interval was exhausted or reached a finite provider curtain. */
  readonly day?: string;
  readonly fromDay: string;
  readonly throughDay: string;
  readonly nextThroughDay: string | null;
  readonly providerLimited: boolean;
}

export class SlackArchiveDiscoveryInvalid extends Error {}

/** Find the newest occupied day; the complete day itself is read through the ordinary census. */
export async function discoverSlackArchiveDay(api: SlackApi, scope: SlackArchiveSlice): Promise<SlackArchiveDiscovery> {
  const oldest = slackDayWindow(utcDayStartMs(scope.fromDay)).oldest;
  const latest = slackDayWindow(utcDayStartMs(scope.throughDay)).latest;
  let cursor: string | undefined;
  const seen = new Set<string>();
  let emptyPages = 0;
  for (let pages = 0; pages < 100; pages++) {
    const sent = cursor;
    const page = await api.conversationHistory({ channelId: scope.channelId, oldest, latest, cursor });
    if (!Array.isArray(page.messages)) throw new SlackArchiveDiscoveryInvalid("Slack archive discovery returned malformed messages");
    let previous = Infinity;
    let newest: number | undefined;
    for (const message of page.messages) {
      const ts = Number(message.ts);
      if (typeof message.ts !== "string" || !/^\d{1,13}\.\d{6}$/.test(message.ts) ||
          !Number.isFinite(ts) || ts > previous || ts < Number(oldest) || ts > Number(latest)) {
        throw new SlackArchiveDiscoveryInvalid("Slack archive discovery did not establish newest-first bounded history");
      }
      newest ??= ts;
      previous = ts;
    }
    cursor = nextCursorOf(page);
    if (cursor !== undefined && (cursor === sent || seen.has(cursor))) {
      throw new SlackArchiveDiscoveryInvalid("Slack archive discovery repeated its cursor");
    }
    if (cursor === undefined && page.has_more === true) throw new SlackArchiveDiscoveryInvalid("Slack archive discovery omitted a continuing cursor");
    if (newest !== undefined) {
      const day = utcDayOf(newest * 1000);
      return { day, fromDay: day, throughDay: scope.throughDay,
        nextThroughDay: day === scope.fromDay ? null : utcDayOf(utcDayStartMs(day) - 86_400_000), providerLimited: false };
    }
    if (cursor === undefined) return { fromDay: scope.fromDay, throughDay: scope.throughDay, nextThroughDay: null, providerLimited: false };
    // The existing Slack Curtain terminator is two advancing-cursor pages with no deeper timestamp.
    if (++emptyPages >= 2) return { fromDay: scope.fromDay, throughDay: scope.throughDay, nextThroughDay: null, providerLimited: true };
    seen.add(cursor);
  }
  throw new SlackArchiveDiscoveryInvalid("Slack archive discovery exceeded its finite page limit");
}
