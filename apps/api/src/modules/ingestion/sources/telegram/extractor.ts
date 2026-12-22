import { Logger } from "@nestjs/common";
import type { Converter } from "../../../../platform/converter/index.js";
import { namedTelegramDay, prepareTelegramAttachment, telegramAttachmentParents } from "./attachment-read.js";
import { parseTelegramAttachment, verifyTelegramOccurrence, verifyTelegramSnapshot, verifyTelegramFileExclusion } from "./attachment-codec.js";
import type {
  ReceivedBotProfile,
  ReceivedDay,
  ReceivedDayRef,
  ReceivedRoster,
  ReceivedStore,
} from "../../../connections/received-store.js";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { type Step, resumable } from "../../resumable.js";
import type { AddressableExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { TELEGRAM_SOURCE_TYPE, type TelegramConfig } from "./config.js";
import { groupTitlesOf, groupTopicsOf, migrationSplitOf } from "./document.js";
import { DayNotInStore, NotATelegramObject, StoreCursorAhead } from "./errors.js";
import { telegramInstructionCatalog } from "./instructions.js";
import { runGatePass } from "./gate-pass.js";
import { checkBotHealth } from "./health.js";
import type { TelegramGroupCalls } from "./membership.js";
import { messagesOldestFirst, telegramDayHeading, unrenderedCount } from "./normalizer.js";
import { DAYS_PER_PASS, cutPass } from "./pass-bound.js";
import { telegramBotUrl, telegramDaySourceObjectId, telegramDayUrl, telegramObjectAddress, topicIdOf } from "./paths.js";
import {
  TELEGRAM_BOT_KIND,
  TELEGRAM_DAY_KIND,
  type TelegramDayRaw,
  type TelegramRaw,
  type TelegramRosterRaw,
} from "./raw.js";
import { telegramReadmeHeading } from "./readme.js";
import type { TelegramEndpoints } from "./telegram-api.js";

/**
 * Telegram walks sealed conversation-days through the received adapter. Ordinary reads use the
 * shared bounded parent-result pipeline; the legacy Entity walk remains compatible with the port.
 * Health and owner-gate checks precede rendering. Attachment downloads/conversion stay inside the
 * authorized Runtime session, and incomplete parents remain durable NULL-version discovery debt.
 * Day Prepare renders store plus retained Manifest facts without provider calls; child Prepare
 * downloads only the requested existing occurrence/artifact through a fresh scoped witness.
 */
export function telegramExtractor(input: {
  readonly converter?: Converter;
  readonly endpoints: TelegramEndpoints;
  /** This server's webhook URL, exactly as `setWebhook` was given it; `undefined` with no public origin. */
  readonly ourWebhookUrl: string | undefined;
  /** The owner gate's two calls — the plugin's one pair, which the webhook's check asks with too (`telegram.ts`). */
  readonly groupCalls: TelegramGroupCalls;
  /** Days one pass renders and one attachment pass pages through; {@link DAYS_PER_PASS} in production. */
  readonly daysPerPass?: number;
}): AddressableExtractor<TelegramConfig, TelegramRaw> {
  const daysPerPass = input.daysPerPass ?? DAYS_PER_PASS;
  return {
    enumerate: (session) => resumable(changedDays(session, input.endpoints, input.ourWebhookUrl, input.groupCalls, daysPerPass)),
    enumerateParents: async function* (session, context) {
      await checkBotHealth(session, input.endpoints, input.ourWebhookUrl);
      await runGatePass(session, input.groupCalls);
      const store = session.received(), bot = await store.botProfile();
      const unopened = new Unopened();
      yield* telegramAttachmentParents(session, context, input.endpoints, input.converter, bot,
        (day) => unopened.tallyDay(day, dayRawOf(bot, day)), daysPerPass);
      const roster = await rosterOf(store, bot, unopened);
      if (unopened.complete) session.observeInstructionCatalog(telegramInstructionCatalog(roster));
      unopened.warn(session.connectionId);
    },
    verifyFileSnapshot: verifyTelegramSnapshot,
    verifyFileExclusion: verifyTelegramFileExclusion,
    verifyOccurrenceFile: verifyTelegramOccurrence,
    fetchObject: (session, context, ref) => parseTelegramAttachment(ref) ? prepareTelegramAttachment(session, context, input.endpoints, input.converter, ref) : renderAddressed(session, context, ref),
  };
}

/**
 * **A stored cursor's only shape: a transaction id**, as the decimal the change set answered it in,
 * within the change marker's column (`bigint`) — a longer one would fail the statement it is bound into
 * as out of range, a `retry` for ever, where it is a cursor no horizon can have been.
 */
const isTransactionId = (cursor: string): boolean => /^\d+$/.test(cursor) && BigInt(cursor) <= LARGEST_MARKER;
const LARGEST_MARKER = 2n ** 63n - 1n;

async function* changedDays(
  session: SourceSession,
  endpoints: TelegramEndpoints,
  ourWebhookUrl: string | undefined,
  calls: TelegramGroupCalls,
  daysPerPass: number,
): AsyncGenerator<Step<Entity<TelegramRaw>>, void> {
  // First, before anything renders: is the token alive, and is the webhook ours. It
  // also records the username every path below is built from.
  await checkBotHealth(session, endpoints, ourWebhookUrl);
  // ⚠⚠ Then the owner gate's pass, **before** the change set, so every group it collects renders its
  // released messages in this very read.
  await runGatePass(session, calls);
  const store = session.received();
  // The username comes from the store, never a fresh `getMe`: a pass and a prepare render from the
  // same stored value, so the same day is the same path.
  const bot = await store.botProfile();
  const since = session.cursor;
  // ⚠⚠ **The cursor-ahead guard**: a cursor the store cannot have handed out — not a
  // transaction id, or above the horizon the change set answers — is `cursorInvalid`, and the runtime
  // discards it and reads again in full, once. The first half is checked before the statement it would
  // be bound into; the second needs the statement's own horizon.
  if (since !== undefined && !isTransactionId(since)) throw StoreCursorAhead.notATransactionId();
  const changes = await store.changes(since);
  if (since !== undefined && BigInt(since) > BigInt(changes.horizon)) throw StoreCursorAhead.aheadOf(since, changes.horizon);
  // ⚠⚠ **At most 500 days a pass**, cut so the cursor never passes a day this read does not render.
  const pass = cutPass(changes, since, daysPerPass);
  const unopened = new Unopened();
  for (const change of pass.days) {
    const day = await store.day(change);
    // Rows are deleted only by a disconnect, which also ends this read's Connection; a day that is
    // empty by now has nothing to render and nothing to retire.
    if (day === null) continue;
    const raw = dayRawOf(bot, day);
    unopened.tallyDay(day, raw);
    yield { kind: "entity", entity: telegramDayEntity(raw) };
  }
  // Catalog acquisition is independent of the day cursor, including an unchanged read.
  const roster = await rosterOf(store, bot, unopened);
  if (unopened.complete) session.observeInstructionCatalog(telegramInstructionCatalog(roster));
  unopened.warn(session.connectionId);
  session.recordCursor(pass.cursor);
}

/** The one admitted roster acquisition shared by the README and completed guide snapshot. */
async function rosterOf(
  store: ReceivedStore,
  bot: ReceivedBotProfile,
  unopened: Unopened,
): Promise<TelegramRosterRaw> {
  const roster = await store.roster();
  unopened.tallyRoster(roster);
  return {
    botId: String(bot.botId),
    botUsername: bot.botUsername,
    groups: roster.groups.map((group) => {
      // A topic's names come from its group's document; a topic the document has not named — or a
      // document that would not open — is a name never seen.
      const named = groupTopicsOf(group.groupDocument);
      // A split pair's halves name each other.
      const split = migrationSplitOf(group.groupDocument);
      return {
        fileKey: group.fileKey,
        ...groupTitlesOf(group.groupDocument),
        chatIds: group.chatIds,
        topics: group.topicIds.map((id) => ({ id, name: null, formerNames: [], ...named.get(id) })),
        ...(split === null ? {} : { split }),
      };
    }),
  };
}

/**
 * **One object, by its address** — prepare's repair of a file the Delivery Buffer no longer holds. It renders from the store with **no call to Telegram**, the
 * same stored username a pass uses, so an unchanged day comes back byte for byte and the Manifest
 * version does not move. The runtime neither floors it nor stamps it.
 *
 * The address is read by its shape: a day renders from its messages, the README from the roster. A
 * day with no stored message, or a README with no group to map, is `DayNotInStore` — an invariant
 * broke; anything else, including another bot's README, is `NotATelegramObject`. Both are `fatal`, so
 * prepare logs every miss and the Device keeps its copy.
 */
async function renderAddressed(session: SourceSession, context: ExtractorContext<TelegramConfig>, ref: ObjectRef): Promise<Entity<TelegramRaw>> {
  const address = telegramObjectAddress(ref);
  if (address === undefined) throw new NotATelegramObject(ref);
  const store = session.received();
  const bot = await store.botProfile();
  // A Connection has one README, its own bot's.
  // Repair a retained legacy row until its complete replacement has been verified.
  if (address.kind === "readme" && (address.botId !== String(bot.botId) || (context.instructionsCatalogMissing === false &&
    !(await context.storedFiles?.([ref]) ?? []).some((file) => file.kind === ref.kind && file.sourceObjectId === ref.sourceObjectId)))) throw new NotATelegramObject(ref);
  const unopened = new Unopened();
  let entity: Entity<TelegramRaw> | undefined;
  if (address.kind === "readme") {
    const roster = await rosterOf(store, bot, unopened);
    if (roster.groups.length > 0) entity = telegramBotEntity(roster);
  } else entity = await dayEntityOf(store, bot, address, unopened, context);
  if (entity === undefined) throw new DayNotInStore(ref);
  unopened.warn(session.connectionId);
  return entity;
}

async function dayEntityOf(
  store: ReceivedStore,
  bot: ReceivedBotProfile,
  address: ReceivedDayRef,
  unopened: Unopened,
  context?: ExtractorContext<TelegramConfig>,
): Promise<Entity<TelegramRaw> | undefined> {
  const day = await store.day(address);
  if (day === null) return undefined;
  let raw = context ? await namedTelegramDay(context, dayRawOf(bot, day)) : dayRawOf(bot, day);
  const stored = context ? (await context.storedFileFacts?.([{ sourceObjectId: telegramDaySourceObjectId(address.fileKey, address.topicId, address.day), kind: TELEGRAM_DAY_KIND }]))?.[0] : undefined;
  if (stored) raw = { ...raw, storedPath: stored.path };
  unopened.tallyDay(day, raw);
  return telegramDayEntity(raw);
}

const logger = new Logger("TelegramExtractor");

/**
 * **One row that will not open or render costs its entry, not its file**: a message renders as a marked `[not rendered: …]` entry — it would not open, its document is of
 * an unknown version or malformed — and a group document that would not open as the title half
 * `(untitled)`. Neither is silent: one warning per read, with the Connection and the counts and nothing
 * a row held. A group counts once, however many of the read's files show it.
 */
class Unopened {
  #messages = 0;
  readonly #groups = new Set<number>();

  tallyDay(day: ReceivedDay, raw: TelegramDayRaw): void {
    this.#messages += unrenderedCount(raw);
    if (day.groupDocument === null) this.#groups.add(day.fileKey);
  }

  tallyRoster(roster: ReceivedRoster): void {
    for (const group of roster.groups) if (groupTitlesOf(group.groupDocument).title === null) this.#groups.add(group.fileKey);
  }

  get complete(): boolean { return this.#messages === 0 && this.#groups.size === 0; }

  warn(connectionId: string): void {
    if (this.#messages === 0 && this.#groups.size === 0) return;
    logger.warn(
      `connection ${connectionId}: ${this.#messages} stored message(s) could not be opened or rendered and ` +
        `show as marked entries; ${this.#groups.size} group document(s) could not be opened and render as (untitled)`,
    );
  }
}

/**
 * **The README's Entity**. Exported for the golden cases, which render the same
 * legacy Entity a pending addressed repair yields.
 *
 * - `stableId` is the **bare bot id**: one README per Connection, nothing for a second part to tell
 *   apart, and no colon — which is how `fetchObject` knows it from a day.
 * - `contentAt` is `undefined`, Slack's roster's reason: its path buckets on no month, and the read's
 *   clock is exactly what `contentAt` is documented not to be.
 * - `title` is the heading, the bot's id and never its mutable username.
 */
export function telegramBotEntity(roster: TelegramRosterRaw): Entity<TelegramRaw> {
  return {
    stableId: providerObjectId(roster.botId),
    sourceType: TELEGRAM_SOURCE_TYPE,
    title: telegramReadmeHeading(roster.botId),
    kind: TELEGRAM_BOT_KIND,
    contentAt: undefined,
    breadcrumbs: [roster.botUsername],
    sourceUrl: telegramBotUrl(roster.botUsername),
    body: undefined,
    raw: roster,
  };
}

export function dayRawOf(bot: ReceivedBotProfile, day: ReceivedDay): TelegramDayRaw {
  return {
    botId: String(bot.botId),
    botUsername: bot.botUsername,
    fileKey: day.fileKey,
    groupTitle: groupTitlesOf(day.groupDocument).title,
    // A topic's current name, from its group's document, for the path — `null` when never seen.
    conversation:
      day.topicId === null
        ? { kind: "plain" }
        : { kind: "topic", topicId: day.topicId, topicName: groupTopicsOf(day.groupDocument).get(day.topicId)?.name ?? null },
    date: day.day,
    // Plain values already, documents opened by the store's one opener: the adapter's messages are the
    // Normalizer's, field for field.
    messages: day.messages,
  };
}

/**
 * **One conversation-day's Entity**. Exported for the golden cases,
 * which render the same Entity a read yields.
 *
 * - `stableId` is `<key>:<yyyy-mm-dd>`, or `<key>:<topic id>:<yyyy-mm-dd>` for a forum topic's day;
 *   `contentAt` the day's UTC midnight.
 * - `title` is the heading — the day, the key and the topic id, never the group's name or the topic's.
 * - `sourceUrl` is the front matter's link: the day's first supergroup message, in the day's order.
 */
export function telegramDayEntity(raw: TelegramDayRaw): Entity<TelegramRaw> {
  const topicId = topicIdOf(raw.conversation);
  return {
    stableId: providerObjectId(telegramDaySourceObjectId(raw.fileKey, topicId, raw.date)),
    sourceType: TELEGRAM_SOURCE_TYPE,
    title: telegramDayHeading(raw),
    kind: TELEGRAM_DAY_KIND,
    contentAt: new Date(`${raw.date}T00:00:00.000Z`),
    breadcrumbs: [raw.botUsername, raw.groupTitle ?? ""],
    sourceUrl: telegramDayUrl(messagesOldestFirst(raw.messages), topicId) ?? undefined,
    body: undefined,
    raw,
  };
}
