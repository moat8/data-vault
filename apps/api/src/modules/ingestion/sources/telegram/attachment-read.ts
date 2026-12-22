import type { Converter } from "../../../../platform/converter/index.js";
import { ConverterRefused } from "../../../../platform/converter/index.js";
import type { ReceivedBotProfile, ReceivedDay, ReceivedDayChange, ReceivedDayRef, ReceivedStore } from "../../../connections/received-store.js";
import type { ManifestFlatFile } from "../../../vault/manifest-files.repository.js";
import type { FileExpectation, OccurrenceRetirement } from "../../../vault/enumeration.js";
import type { Entity } from "../../entity.js";
import type { ExtractorContext, ObjectRef, ParentResult, PushParent } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { TELEGRAM_ATTACHMENT_REVISION, artifactProof, artifactVersion, attachmentKind, digest, parseTelegramAttachment, readArtifactVersion,
  telegramAttachmentId, telegramFamilyPrefix, telegramOccurrencePrefix, verifyTelegramSnapshot, type ArtifactProof } from "./attachment-codec.js";
import { admitTelegramAttachment, ATTACHMENT_REFUSED, ATTACHMENT_TOO_LARGE, ATTACHMENT_WAITING, convertTelegramAttachment,
  telegramAttachmentEntity, telegramAttachmentLeaf, telegramAttachmentPath, telegramAttachmentPlacement } from "./attachments.js";
import type { TelegramConfig } from "./config.js";
import { familyKeyOf, readMessageDocument, type TelegramDocumentDescriptor } from "./document.js";
import { TelegramAttachmentTooLarge } from "./download.js";
import { StoreCursorAhead, NotATelegramObject } from "./errors.js";
import { dayRawOf, telegramDayEntity } from "./extractor.js";
import { parseTelegramDaySourceObjectId, telegramDaySourceObjectId, topicIdOf } from "./paths.js";
import { TELEGRAM_DAY_KIND, type TelegramAttachmentRaw, type TelegramAttachmentResult, type TelegramDayRaw, type TelegramRaw } from "./raw.js";
import { BotApiError, type TelegramEndpoints } from "./telegram-api.js";
import type { AttachmentMode } from "./attachment-codec.js";
import { TelegramAttachmentPending } from "./download.js";
import { DAYS_PER_PASS } from "./pass-bound.js";

interface Cursor { turn?: 0 | 1 | 2 | 3; revision?: string; since?: string; horizon?: string; scanCeiling?: string; after?: ReceivedDayChange; debtAfter?: string; orphanAfter?: string }
export function decodeTelegramCursor(value: string | undefined): Cursor {
  if (value === undefined) return {};
  if (/^\d+$/.test(value) && BigInt(value) <= 2n ** 63n - 1n) return { since: value };
  try {
    if (!value.startsWith("tgc1:") || value.length > 8192) throw new Error();
    const cursor = JSON.parse(Buffer.from(value.slice(5), "base64url").toString("utf8")) as Cursor;
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) throw new Error();
    // An earlier envelope pinned only xmin; restart its finite scan without moving received progress.
    if (cursor.scanCeiling === undefined) { delete cursor.horizon; delete cursor.after; }
    for (const marker of [cursor.since, cursor.horizon, cursor.scanCeiling]) if (marker !== undefined && (typeof marker !== "string" || !/^\d+$/.test(marker) || BigInt(marker) > 2n ** 63n - 1n)) throw new Error();
    if (cursor.after !== undefined && (!cursor.horizon || !validDayChange(cursor.after))) throw new Error();
    for (const keyset of [cursor.debtAfter, cursor.orphanAfter]) if (keyset !== undefined && (typeof keyset !== "string" || keyset.length > 4096)) throw new Error();
    if (cursor.turn !== undefined && ![0, 1, 2, 3].includes(cursor.turn)) throw new Error();
    if (cursor.revision !== undefined && cursor.revision !== TELEGRAM_ATTACHMENT_REVISION) return {};
    return cursor;
  } catch { throw StoreCursorAhead.notATransactionId(); }
}
function validDayChange(value: ReceivedDayChange): boolean {
  return value !== null && typeof value === "object" && Number.isSafeInteger(value.fileKey) && value.fileKey < 0 &&
    (value.topicId === null || Number.isSafeInteger(value.topicId) && value.topicId > 0) && /^\d{4}-\d{2}-\d{2}$/.test(value.day) && /^\d+$/.test(value.firstChange);
}
export const encodeTelegramCursor = (cursor: Cursor): string => `tgc1:${Buffer.from(JSON.stringify({ ...cursor, revision: TELEGRAM_ATTACHMENT_REVISION })).toString("base64url")}`;
const refOf = (day: ReceivedDayRef): ObjectRef => ({ sourceObjectId: telegramDaySourceObjectId(day.fileKey, day.topicId, day.day), kind: TELEGRAM_DAY_KIND });
const messageKey = (message: { chatId: number; messageId: number }): string => `${message.chatId}:${message.messageId}`;
const expectation = (session: SourceSession, fact: ManifestFlatFile): FileExpectation => ({ sourceType: session.sourceType,
  sourceObjectId: fact.sourceObjectId, kind: fact.kind, path: fact.path, contentHash: fact.contentHash,
  sourceVersion: fact.sourceVersion, unretrievableCode: fact.unretrievableCode });

/** Interleave bounded changed/debt/orphan slots; each entry carries only its proved prefix checkpoint. */
export async function* telegramAttachmentParents(session: SourceSession, context: ExtractorContext<TelegramConfig>,
  endpoints: TelegramEndpoints, converter: Converter | undefined, bot: ReceivedBotProfile,
  observeDay: (day: ReceivedDay) => void, daysPerPass = DAYS_PER_PASS): AsyncGenerator<PushParent<TelegramRaw>> {
  const store = session.received();
  let cursor = decodeTelegramCursor(session.cursor), through: ReceivedDayChange | null = null;
  const counts = [0, 0, 0], finished = [false, false, false], limits = [daysPerPass, 2 * daysPerPass, 32];
  let changesPage: Awaited<ReturnType<ReceivedStore["changes"]>> | undefined;
  let changeIndex = 0;
  const visited = new Set<string>();
  const parent = async (ref: ReceivedDayRef, next: Cursor, marker: ReceivedDayChange | null,
    orphans: readonly ManifestFlatFile[] = []): Promise<PushParent<TelegramRaw> | undefined> => {
    const key = JSON.stringify(ref);
    if (visited.has(key)) return undefined;
    session.signal.throwIfAborted();
    const day = await store.day(ref);
    if (day === null) return undefined;
    visited.add(key); observeDay(day);
    return { parent: refOf(day), received: { day: ref, snapshotRevision: day.snapshotRevision },
      checkpoint: { cursor: encodeTelegramCursor(next), through: marker },
      results: attachmentDay(session, context, endpoints, converter, bot, day, orphans) };
  };
  while (finished.some((done, index) => !done && counts[index]! < limits[index]!)) {
    session.signal.throwIfAborted();
    // Two debt slots per changed slot make the retry keyset wrap even if every new parent stays pending.
    const turn = cursor.turn ?? 0, category = turn === 0 ? 0 : turn === 3 ? 2 : 1;
    const next: Cursor = { ...cursor, turn: ((turn + 1) % 4) as 0 | 1 | 2 | 3 };
    if (finished[category] || counts[category]! >= limits[category]!) { cursor = next; continue; }
    counts[category]! += 1;
    if (category === 0) {
      changesPage ??= await store.changes(cursor.since, { limit: daysPerPass, ...(cursor.horizon ? { horizon: cursor.horizon } : {}),
        ...(cursor.scanCeiling ? { scanCeiling: cursor.scanCeiling } : {}), ...(cursor.after ? { after: cursor.after } : {}) });
      const changes = changesPage, change = changes.days[changeIndex++];
      if (cursor.since !== undefined && BigInt(cursor.since) > BigInt(changes.horizon)) throw StoreCursorAhead.aheadOf(cursor.since, changes.horizon);
      if (change && (changeIndex < changes.days.length || changes.next)) {
        next.since = cursor.since ?? "0"; next.horizon = changes.horizon; next.scanCeiling = changes.scanCeiling; next.after = change;
      } else {
        next.since = changes.horizon; delete next.horizon; delete next.scanCeiling; delete next.after; finished[0] = true;
      }
      if (change) {
        const ref = { fileKey: change.fileKey, topicId: change.topicId, day: change.day };
        const result = await parent(ref, next, change);
        // A disappeared acquisition is not a visited durable prefix, even if a later day could render.
        if (!result && !visited.has(JSON.stringify(ref))) break;
        if (result) yield result;
        through = change;
      }
    } else if (category === 1) {
      let page = await context.pendingParents?.({ kinds: [TELEGRAM_DAY_KIND], limit: 1, ...(cursor.debtAfter ? { after: cursor.debtAfter } : {}) });
      if (page && !page.files.length && cursor.debtAfter) page = await context.pendingParents?.({ kinds: [TELEGRAM_DAY_KIND], limit: 1 });
      if (page?.next) next.debtAfter = page.next;
      else { delete next.debtAfter; finished[1] = true; }
      const file = page?.files[0], ref = file ? parseTelegramDaySourceObjectId(file.sourceObjectId) : undefined;
      if (ref) { const result = await parent(ref, next, through); if (result) yield result; }
    } else {
      let page = await context.storedFilePage?.({ prefix: "tga1:", orphansOnly: true, limit: 1, ...(cursor.orphanAfter ? { after: cursor.orphanAfter } : {}) });
      if (page && !page.files.length && cursor.orphanAfter) page = await context.storedFilePage?.({ prefix: "tga1:", orphansOnly: true, limit: 1 });
      if (page?.next) next.orphanAfter = page.next;
      else { delete next.orphanAfter; finished[2] = true; }
      const file = page?.files[0], address = file ? parseTelegramAttachment(file) : undefined;
      const witness = address ? await store.occurrenceWitness(address.chatId, address.messageId) : null;
      if (witness && file) {
        const ref = { fileKey: witness.fileKey, topicId: witness.topicId, day: witness.day };
        if (visited.has(JSON.stringify(ref))) {
          // This earlier stream did not acquire the orphan; retry it first next read without skipping its key.
          cursor = { ...cursor, turn: 3 }; session.recordCursor(encodeTelegramCursor(cursor)); break;
        }
        const result = await parent(ref, next, through, [file]);
        if (result) yield result;
      }
    }
    cursor = next;
    session.recordCursor(encodeTelegramCursor(cursor));
  }
}

async function occurrenceFacts(context: ExtractorContext<TelegramConfig>, prefix: string): Promise<readonly ManifestFlatFile[]> {
  const page = await context.storedFilePage?.({ prefix, limit: 1024 });
  // A truncated set never certifies a full workbook.
  return page?.next ? [] : page?.files ?? [];
}
function completedSnapshot(facts: readonly ManifestFlatFile[], mode: string, hint?: string): { files: readonly ManifestFlatFile[]; proof: ArtifactProof; prefix: string } | undefined {
  const groups = new Map<string, ManifestFlatFile[]>();
  for (const fact of facts) {
    const address = parseTelegramAttachment(fact);
    if (!address || address.original || address.mode !== mode) continue;
    const prefix = `${telegramOccurrencePrefix(address)}${address.mode}:`;
    const group = groups.get(prefix) ?? [];
    group.push(fact); groups.set(prefix, group);
  }
  for (const [prefix, files] of groups) {
    const proof = readArtifactVersion(files[0]?.sourceVersion ?? null);
    if (proof?.revision === TELEGRAM_ATTACHMENT_REVISION && proof.hint === hint && verifyTelegramSnapshot(files, proof)) return { files, proof, prefix };
  }
  return undefined;
}
// Text decoding depends on declared encoding; a family identity alone cannot certify those bytes.
function textHint(admission: ReturnType<typeof admitTelegramAttachment>): string | undefined {
  return admission.kind === "admitted" && ["txt", "md", "csv", "text"].includes(admission.mode) ? digest(admission.descriptor.mime_type ?? "") : undefined;
}
function namedResult(name: string, admission: ReturnType<typeof admitTelegramAttachment>, facts: readonly ManifestFlatFile[]): TelegramAttachmentResult {
  if (admission.kind === "excluded") return { name, leaves: [], reason: admission.reason };
  const ready = admission.kind === "admitted" ? completedSnapshot(facts, admission.mode, textHint(admission)) : undefined;
  const refused = facts.find((fact) => fact.unretrievableCode !== null);
  return { name, leaves: facts.filter((fact) => fact.contentHash !== null).map((fact) => fact.path.split("/").at(-1)!).sort(),
    ...(ready ? { proof: ready.proof.snapshot } : {}),
    ...(ready ? {} : { reason: admission.kind !== "admitted" ? admission.reason : refused ?
      refused.unretrievableCode === "too_large" && parseTelegramAttachment(refused)?.original ? ATTACHMENT_TOO_LARGE : ATTACHMENT_REFUSED : ATTACHMENT_WAITING }) };
}
export async function namedTelegramDay(context: ExtractorContext<TelegramConfig>, raw: TelegramDayRaw): Promise<TelegramDayRaw> {
  const attachments: Record<string, TelegramAttachmentResult> = {};
  for (const message of raw.messages) {
    const opened = readMessageDocument(message.document);
    if (!opened.ok || opened.document.media?.kind !== "document") continue;
    const media = opened.document.media;
    if (!media.descriptor && !media.descriptor_issue) continue;
    const admission = admitTelegramAttachment(media), name = media.file_name || "attachment";
    if (admission.kind === "excluded") { attachments[messageKey(message)] = namedResult(name, admission, []); continue; }
    const facts = media.descriptor ? await occurrenceFacts(context, telegramOccurrencePrefix({ familyKey: familyKeyOf(media.descriptor.file_unique_id), ...message })) : [];
    attachments[messageKey(message)] = namedResult(name, admission, facts);
  }
  return { ...raw, attachments };
}
function parentVersion(raw: TelegramDayRaw): string {
  const messages = raw.messages.map((message) => {
    const opened = readMessageDocument(message.document);
    let document: unknown = message.document;
    if (opened.ok) {
      const media = opened.document.media;
      document = media?.kind === "document" && media.descriptor ? { ...opened.document, media: { ...media,
        descriptor: { file_unique_id: media.descriptor.file_unique_id, mime_type: media.descriptor.mime_type, file_size: media.descriptor.file_size } } } : opened.document;
    }
    return { chatId: message.chatId, messageId: message.messageId, sentAt: message.sentAt, editedAt: message.editedAt, kind: message.kind, document };
  });
  return `tgp1:${TELEGRAM_ATTACHMENT_REVISION}:${digest(JSON.stringify([messages, raw.attachments ?? {}]))}`;
}

function witnessDescriptors(witnesses: readonly { message: { document: string | null } }[], familyKey: string,
  primary: TelegramDocumentDescriptor): TelegramDocumentDescriptor[] {
  const candidates = new Map([[primary.file_id, primary]]);
  for (const witness of witnesses) {
    const opened = readMessageDocument(witness.message.document);
    const descriptor = opened.ok && opened.document.media?.kind === "document" ? opened.document.media.descriptor : undefined;
    if (descriptor && familyKeyOf(descriptor.file_unique_id) === familyKey) candidates.set(descriptor.file_id, descriptor);
  }
  return [...candidates.values()].slice(0, 4);
}
async function convertWitnesses(session: SourceSession, endpoints: TelegramEndpoints, converter: Converter | undefined,
  descriptors: readonly TelegramDocumentDescriptor[], mode: AttachmentMode, name: string, savedMode = false) {
  let failure: unknown = new TelegramAttachmentPending();
  for (const descriptor of descriptors) {
    try { return await convertTelegramAttachment(session, endpoints, converter, descriptor, mode, name, savedMode); }
    catch (error) {
      if (session.signal.aborted) throw session.signal.reason;
      if (!(error instanceof TelegramAttachmentPending) && !(error instanceof BotApiError && ![401, 429].includes(error.status))) throw error;
      failure = error;
    }
  }
  throw failure;
}

async function* attachmentDay(session: SourceSession, context: ExtractorContext<TelegramConfig>, endpoints: TelegramEndpoints,
  converter: Converter | undefined, bot: ReceivedBotProfile, day: ReceivedDay, orphans: readonly ManifestFlatFile[]): AsyncGenerator<ParentResult<TelegramRaw>> {
  const parent = refOf(day), original = dayRawOf(bot, day);
  let raw = await namedTelegramDay(context, original);
  const results: Record<string, TelegramAttachmentResult> = { ...raw.attachments };
  const known = [...new Map([...(await context.storedFiles?.([parent]))?.[0]?.children ?? [], ...orphans]
    .map((fact) => [JSON.stringify([fact.sourceObjectId, fact.kind]), fact])).values()];
  const children = new Set<string>();
  const retirements: OccurrenceRetirement[] = [];
  const excludedOccurrences = new Set<string>();
  let ready = true, discovery = true;
  yield { kind: "entity", entity: { ...telegramDayEntity(raw), sourceType: session.sourceType }, version: null };
  const membership = (file: ObjectRef): ParentResult<TelegramRaw> => {
    children.add(JSON.stringify([file.sourceObjectId, file.kind]));
    return { kind: "membership", parent, child: file };
  };
  for (const message of day.messages) {
    session.signal.throwIfAborted();
    const opened = readMessageDocument(message.document);
    if (!opened.ok) { ready = discovery = false; continue; }
    const media = opened.document.media;
    if (media?.kind !== "document" || (!media.descriptor && !media.descriptor_issue)) continue;
    const admission = admitTelegramAttachment(media), name = media.file_name || "attachment";
    const familyKey = media.descriptor ? familyKeyOf(media.descriptor.file_unique_id) : undefined;
    const previousResult = results[messageKey(message)];
    const relevant = familyKey ? await occurrenceFacts(context, telegramOccurrencePrefix({ familyKey, ...message })) : [];
    if (admission.kind === "excluded" && familyKey) {
      excludedOccurrences.add(messageKey(message));
      const artifacts = relevant.filter(fact => {
        const address = parseTelegramAttachment(fact);
        if (!address) return false;
        if (address.original || attachmentKind(address.mode) !== "spreadsheet_tab") return true;
        const group = relevant.filter(other => parseTelegramAttachment(other)?.mode === address.mode && !parseTelegramAttachment(other)?.original);
        return verifyTelegramSnapshot(group, readArtifactVersion(fact.sourceVersion));
      });
      await context.observeFileExclusion?.({ file: { sourceObjectId: admission.descriptor.file_unique_id, name, mime: admission.descriptor.mime_type },
        artifacts: artifacts.map(({ sourceObjectId, kind }) => ({ sourceObjectId, kind })), proof: { document: message.document },
        received: { day: { fileKey: day.fileKey, topicId: day.topicId, day: day.day }, snapshotRevision: day.snapshotRevision },
        occurrence: { chatId: message.chatId, messageId: message.messageId, familyKey } });
      continue;
    }
    if (admission.kind !== "admitted" || !familyKey) {
      if (admission.kind === "pending") { ready = discovery = false; }
      if (admission.kind === "refused" && admission.book) { ready = discovery = false; }
      if (known.some((fact) => { const address = parseTelegramAttachment(fact); return address?.chatId === message.chatId && address.messageId === message.messageId; })) ready = false;
      for (const fact of relevant) yield membership(fact);
      continue;
    }
    const hint = textHint(admission);
    const own = completedSnapshot(relevant, admission.mode, hint);
    // A new text occurrence must observe response charset/JSON compatibility before reusing decoded bytes.
    const familyPage = own || hint !== undefined ? undefined : await context.storedFilePage?.({ prefix: telegramFamilyPrefix(familyKey), limit: 1024 });
    const donor = own ?? completedSnapshot(familyPage?.files ?? [], admission.mode, hint);
    if (donor) {
      const leaves: string[] = [];
      const snapshot = { prefix: donor.prefix, expected: donor.files.map((file) => expectation(session, file)), proof: donor.proof };
      for (const fact of donor.files) {
        const address = { familyKey, chatId: message.chatId, messageId: message.messageId, mode: admission.mode, key: parseTelegramAttachment(fact)!.key };
        const fileRaw = { attachment: true as const, address, placement: raw, filename: name, sheetTitle: address.key };
        const placement = telegramAttachmentPlacement(fileRaw), id = placement.sourceObjectId;
        const targetFact = relevant.find((target) => target.sourceObjectId === id && target.kind === placement.kind);
        const segments = placement.segments;
        if (!targetFact || targetFact.sourceVersion !== fact.sourceVersion || targetFact.path !== telegramAttachmentPath(fileRaw)) {
          yield { kind: "alias", alias: { target: { sourceObjectId: id, kind: placement.kind, segments, version: fact.sourceVersion! }, donor: fact,
            snapshot,
            occurrence: { chatId: message.chatId, messageId: message.messageId, familyKey } } };
          leaves.push(telegramAttachmentLeaf(fileRaw));
        } else leaves.push(targetFact.path.split("/").at(-1)!);
        yield membership({ sourceObjectId: id, kind: placement.kind });
      }
      results[messageKey(message)] = { name, leaves: leaves.sort(), proof: donor.proof.snapshot };
    } else {
      // Store failures stay outside the provider catch; each candidate is a current unheld witness.
      const descriptors = witnessDescriptors(await session.received().familyWitnesses(familyKey, 32), familyKey, admission.descriptor);
      let converted;
      try { converted = await convertWitnesses(session, endpoints, converter, descriptors, admission.mode, admission.name); }
      catch (error) {
        if (session.signal.aborted) throw session.signal.reason;
        const document = attachmentKind(admission.mode) !== "spreadsheet_tab";
        if (error instanceof ConverterRefused || error instanceof TelegramAttachmentTooLarge) {
          // A refused original has no sheet inventory; keep it outside the actual artifact prefix.
          const address = { familyKey, chatId: message.chatId, messageId: message.messageId, mode: admission.mode, key: "",
            ...(!document ? { original: true as const } : {}) };
          const previous = relevant.find((fact) => fact.sourceObjectId === telegramAttachmentId(address) && fact.kind === "uploaded_file");
          const reason = !document && error instanceof TelegramAttachmentTooLarge ? ATTACHMENT_TOO_LARGE : ATTACHMENT_REFUSED;
          const fileRaw: TelegramAttachmentRaw = { attachment: true, address, placement: raw, filename: name, sheetTitle: "",
            ...(previous ? { storedPath: previous.path } : {}), content: { code: error instanceof TelegramAttachmentTooLarge ? "too_large" : "refused_by_source", detail: reason } };
          yield { kind: "entity", entity: { ...telegramAttachmentEntity(fileRaw), sourceType: session.sourceType }, version: `tgar1:${admission.mode}` };
          yield membership({ sourceObjectId: telegramAttachmentId(address), kind: "uploaded_file" });
          results[messageKey(message)] = { name, leaves: relevant.filter((fact) => fact.contentHash).map((fact) => fact.path.split("/").at(-1)!).sort(), reason };
          if (!document) ready = discovery = false;
        } else {
          yield { kind: "failure", ref: parent, error };
          ready = false;
          if (!document) discovery = false;
        }
        for (const fact of relevant) yield membership(fact);
        continue;
      }
      const proof = artifactProof(admission.mode, converted.artifacts, hint), leaves: string[] = [];
      for (const artifact of converted.artifacts) {
        session.signal.throwIfAborted();
        const address = { familyKey, chatId: message.chatId, messageId: message.messageId, mode: admission.mode, key: artifact.key };
        const fileRaw: TelegramAttachmentRaw = { attachment: true, address, placement: raw, filename: name, sheetTitle: artifact.key, content: artifact.text };
        const id = telegramAttachmentId(address), version = artifactVersion(proof, artifact.text), leaf = telegramAttachmentLeaf(fileRaw);
        const current = relevant.find((fact) => fact.sourceObjectId === id && fact.kind === attachmentKind(admission.mode));
        if (!current || current.sourceVersion !== version || !current.contentHash || current.unretrievableCode !== null || current.path.split("/").at(-1) !== leaf) {
          yield { kind: "entity", entity: { ...telegramAttachmentEntity(fileRaw), sourceType: session.sourceType }, version };
        }
        yield membership({ sourceObjectId: id, kind: attachmentKind(admission.mode) }); leaves.push(leaf);
      }
      results[messageKey(message)] = { name, leaves: leaves.sort(), proof: proof.snapshot };
    }
    if (JSON.stringify(previousResult) !== JSON.stringify(results[messageKey(message)])) {
      raw = { ...original, attachments: { ...results } };
      yield { kind: "entity", entity: { ...telegramDayEntity(raw), sourceType: session.sourceType }, version: null };
    }
  }
  // Only known current messages can retire their old occurrence rows; unknown documents retain everything.
  for (const fact of known) {
    if (children.has(JSON.stringify([fact.sourceObjectId, fact.kind]))) continue;
    const address = parseTelegramAttachment(fact);
    if (!address) continue;
    if (excludedOccurrences.has(messageKey(address))) continue;
    const message = day.messages.find((message) => message.chatId === address.chatId && message.messageId === address.messageId);
    if (!message) continue;
    const opened = readMessageDocument(message.document);
    if (!opened.ok || opened.document.media?.kind === "document" && opened.document.media.descriptor_issue) continue;
    const current = opened.document.media?.kind === "document" ? opened.document.media.descriptor : undefined;
    const familyKey = current ? familyKeyOf(current.file_unique_id) : null;
    if (familyKey === address.familyKey && (!ready || !discovery)) continue;
    retirements.push({ expected: expectation(session, { ...fact, sizeBytes: null }), occurrence: { chatId: address.chatId, messageId: address.messageId, familyKey } });
  }
  if (JSON.stringify(raw.attachments) !== JSON.stringify(results)) {
    raw = { ...original, attachments: { ...results } };
    yield { kind: "entity", entity: { ...telegramDayEntity(raw), sourceType: session.sourceType }, version: null };
  }
  if (!discovery) yield { kind: "awaiting", discoveryUnknown: true };
  yield { kind: "complete", parent, settlement: ready && discovery ? { version: parentVersion(raw) } : null, retirements };
}

export async function prepareTelegramAttachment(session: SourceSession, context: ExtractorContext<TelegramConfig>, endpoints: TelegramEndpoints,
  converter: Converter | undefined, ref: ObjectRef): Promise<Entity<TelegramRaw>> {
  const address = parseTelegramAttachment(ref);
  if (!address || address.original) throw new NotATelegramObject(ref);
  const found = (await context.storedFileFacts?.([ref]))?.[0] ?? (await context.storedFiles?.([ref]))?.[0];
  if (!found) throw new NotATelegramObject(ref);
  const store = session.received(), witnesses = await store.familyWitnesses(address.familyKey, 32);
  const occurrence = await store.occurrenceWitness(address.chatId, address.messageId);
  if (!occurrence) throw new NotATelegramObject(ref);
  const opened = readMessageDocument(occurrence.message.document);
  if (!opened.ok || opened.document.media?.kind !== "document") throw new NotATelegramObject(ref);
  const name = opened.document.media.file_name || "attachment";
  if (admitTelegramAttachment(opened.document.media).kind === "excluded") {
    const bot = await store.botProfile(), day = await store.day(occurrence);
    if (!day) throw new NotATelegramObject(ref);
    return { ...telegramAttachmentEntity({ attachment: true, address, placement: dayRawOf(bot, day), filename: name, sheetTitle: address.key,
      storedPath: found.path, content: { code: "refused_by_source", detail: "Not exported: format excluded" } }), sourceType: session.sourceType };
  }
  if (!opened.document.media.descriptor || familyKeyOf(opened.document.media.descriptor.file_unique_id) !== address.familyKey) throw new NotATelegramObject(ref);
  const descriptors = witnessDescriptors(witnesses, address.familyKey, opened.document.media.descriptor);
  const converted = await convertWitnesses(session, endpoints, converter, descriptors, address.mode, name, true);
  const artifact = converted.artifacts.find((artifact) => artifact.key === address.key);
  if (!artifact) throw new NotATelegramObject(ref);
  const bot = await store.botProfile(), day = await store.day(occurrence);
  if (!day) throw new NotATelegramObject(ref);
  return { ...telegramAttachmentEntity({ attachment: true, address, placement: dayRawOf(bot, day), filename: name, sheetTitle: artifact.key, storedPath: found.path, content: artifact.text }), sourceType: session.sourceType };
}
