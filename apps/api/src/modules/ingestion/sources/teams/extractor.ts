import type {Entity} from "../../entity.js";
import {ObjectReadFailure, READ_WIDE_OUTCOMES} from "../../source-outcome.js";
import {resumable, type Step} from "../../resumable.js";
import type {Extractor, ExtractorContext} from "../../source-plugin.js";
import type {SourceSession} from "../../source-session.js";
import {TEAMS_API_ORIGIN, TeamsApi, TeamsReadLimit, type TeamsItem, type TeamsMessage} from "./teams-api.js";
import {isTeamsMessageId, TeamsLegacyIdentity} from "./identity.js";
import {classifyTeamsError} from "./errors.js";
import {teamsEntity, type TeamsRaw} from "./raw.js";

export function teamsExtractor(origin = TEAMS_API_ORIGIN, now: () => number = Date.now): Extractor<Record<string, never>, TeamsRaw> {
  return {enumerate: (session, context) => {
    const started = now();
    const api = new TeamsApi(session, origin, () => { if (now() - started >= 2 * 60 * 60 * 1000) throw new TeamsReadLimit(); });
    return resumable(walk(session, context, api));
  }};
}
async function* walk(session: SourceSession, context: ExtractorContext<Record<string, never>>, api: TeamsApi): AsyncGenerator<Step<Entity<TeamsRaw>>, void> {
  if (!context.providerAccountId || !context.pathName) throw new Error("Teams Connection has no bound account folder");
  await checkSavedIdentities(session, context);
  const placement = {account: context.providerAccountId, connectionName: context.pathName};
  if (await api.account() !== placement.account) throw new Error("Teams returned a different account");
  const seen = new Set<string>();
  function entity(kind: TeamsRaw["kind"], item: TeamsItem | TeamsMessage, parents: TeamsRaw["parents"]): Step<Entity<TeamsRaw>> | undefined {
    const value = teamsEntity({...placement, kind, item, parents});
    const key = JSON.stringify([kind, value.stableId]);
    if (seen.has(key)) {
      session.markIncomplete("Teams returned a repeated object identity");
      return undefined;
    }
    seen.add(key);
    return {kind: "entity", entity: value};
  }
  async function* list(kind: TeamsRaw["kind"], pages: AsyncIterable<readonly TeamsItem[]>, parents: TeamsRaw["parents"]): AsyncGenerator<Step<Entity<TeamsRaw>>, void> {
    try { for await (const page of pages) for (const item of page) { const result = entity(kind, item, parents); if (result) yield result; } }
    catch (error) { yield failure(session, error); }
  }
  yield* list("user", api.users(), []);
  try {
    for await (const page of api.teams()) for (const team of page) {
      const result = entity("team", team, []); if (!result) continue; yield result;
      const teamParent = {id: team.id, title: team.title};
      try {
        for await (const channels of api.channels(team.id)) for (const channel of channels) {
          const channelResult = entity("channel", channel, [teamParent]); if (!channelResult) continue; yield channelResult;
          yield* list("message", api.channelMessages(team.id, channel.id), [teamParent, {id: channel.id, title: channel.title}]);
        }
      } catch (error) { yield failure(session, error); }
    }
  } catch (error) { yield failure(session, error); }
  try {
    for await (const page of api.chats()) for (const chat of page) {
      const result = entity("chat", chat, []); if (!result) continue; yield result;
      yield* list("message", api.chatMessages(chat.id), [{id: chat.id, title: chat.title}]);
    }
  } catch (error) { yield failure(session, error); }
}
/** The old Manifest has no parent IDs. Do not guess an owner or create duplicate native copies. */
async function checkSavedIdentities(session: SourceSession, context: ExtractorContext<Record<string, never>>): Promise<void> {
  if (!context.storedFilePage) throw new Error("Teams needs saved file identity facts before reading");
  let after: string | undefined;
  const cursors = new Set<string>();
  do {
    session.signal.throwIfAborted();
    const page = await context.storedFilePage({kinds: ["message"], limit: 512, ...(after === undefined ? {} : {after})});
    if (page.files.some(file => !isTeamsMessageId(file.sourceObjectId))) throw new TeamsLegacyIdentity();
    after = page.next;
    if (after !== undefined) {
      if (cursors.has(after)) throw new Error("Teams saved file facts repeated a page");
      cursors.add(after);
    }
  } while (after !== undefined);
}

function failure(session: SourceSession, error: unknown): Step<Entity<TeamsRaw>> {
  const outcome = classifyTeamsError(error);
  if (READ_WIDE_OUTCOMES.includes(outcome.kind) || outcome.kind === "retry") throw error;
  session.markIncomplete("Teams did not provide a complete container listing");
  return {kind: "skip", error: new ObjectReadFailure(error, "Teams container")};
}
