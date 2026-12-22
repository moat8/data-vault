import { createHash } from "node:crypto";
import type { ManifestFlatFile, ManifestFileFacts } from "../../../vault/manifest-files.repository.js";
import { providerObjectId, type ProviderObjectId } from "../../provider-object-id.js";
import type { ObjectRef, OccurrenceProof, ObservedFileExclusion } from "../../source-plugin.js";
import { familyKeyOf, readMessageDocument } from "./document.js";

export const TELEGRAM_ATTACHMENT_REVISION = "2";
export const ATTACHMENT_MODES = ["pdf", "docx", "pptx", "odt", "odp", "xlsx", "xls", "ods", "txt", "md", "csv", "text"] as const;
export type AttachmentMode = typeof ATTACHMENT_MODES[number];
export const attachmentKind = (mode: AttachmentMode): string => ["xlsx", "xls", "ods"].includes(mode) ? "spreadsheet_tab" : "uploaded_file";
export const attachmentExtension = (mode: AttachmentMode): "md" | "csv" | "txt" => mode === "txt" || mode === "text" ? "txt" : mode === "csv" || attachmentKind(mode) === "spreadsheet_tab" ? "csv" : "md";
export interface TelegramAttachmentAddress { familyKey: string; chatId: number; messageId: number; mode: AttachmentMode; key: string; original?: true }
export const telegramFamilyPrefix = (familyKey: string): string => `tga1:${familyKey}:`;
export const telegramOccurrencePrefix = (value: Pick<TelegramAttachmentAddress, "familyKey" | "chatId" | "messageId">): string => `${telegramFamilyPrefix(value.familyKey)}${value.chatId}:${value.messageId}:`;
export function telegramAttachmentId(value: TelegramAttachmentAddress): ProviderObjectId {
  if (!/^[a-f0-9]{64}$/.test(value.familyKey) || !Number.isSafeInteger(value.chatId) || value.chatId >= 0 ||
      !Number.isSafeInteger(value.messageId) || value.messageId <= 0 || !ATTACHMENT_MODES.includes(value.mode) || Buffer.byteLength(value.key) > 1024 ||
      (attachmentKind(value.mode) !== "spreadsheet_tab" && value.key !== "") ||
      (value.original && (attachmentKind(value.mode) !== "spreadsheet_tab" || value.key !== ""))) throw new Error("Invalid Telegram attachment address");
  return providerObjectId(`${telegramOccurrencePrefix(value)}${value.mode}${value.original ? "-original" : ""}:${Buffer.from(value.key).toString("base64url")}`);
}
export function parseTelegramAttachment(ref: ObjectRef): TelegramAttachmentAddress | undefined {
  const match = /^tga1:([a-f0-9]{64}):(-[1-9]\d*):([1-9]\d*):([a-z0-9]+)(-original)?:([A-Za-z0-9_-]*)$/.exec(ref.sourceObjectId);
  if (!match) return undefined;
  try {
    const key = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(match[6]!, "base64url"));
    const address = { familyKey: match[1]!, chatId: Number(match[2]), messageId: Number(match[3]), mode: match[4] as AttachmentMode, key,
      ...(match[5] ? { original: true as const } : {}) };
    return telegramAttachmentId(address) === ref.sourceObjectId && ref.kind === (address.original ? "uploaded_file" : attachmentKind(address.mode)) ? address : undefined;
  } catch { return undefined; }
}
export const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
export interface ArtifactProof { mode: AttachmentMode; count: number; keys: string; snapshot: string; hint?: string }
export function artifactProof(mode: AttachmentMode, artifacts: readonly { key: string; text: string | Uint8Array }[], hint?: string): ArtifactProof {
  const ordered = artifacts.map((a) => [a.key, digest(a.text)] as const).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return { mode, count: ordered.length, keys: digest(JSON.stringify(ordered.map(([key]) => key))), snapshot: digest(JSON.stringify(ordered)), ...(hint ? { hint } : {}) };
}
export function artifactVersion(proof: ArtifactProof, text: string | Uint8Array): string {
  return `tgav1:${TELEGRAM_ATTACHMENT_REVISION}:${proof.mode}:${proof.count}:${proof.keys}:${proof.snapshot}:${digest(text)}${proof.hint ? `:${proof.hint}` : ""}`;
}
export function readArtifactVersion(version: string | null): (ArtifactProof & { artifact: string; revision: string }) | undefined {
  const match = /^tgav1:([^:]+):([a-z0-9]+):([1-9]\d*):([a-f0-9]{64}):([a-f0-9]{64}):([a-f0-9]{64})(?::([a-f0-9]{64}))?$/.exec(version ?? "");
  if (!match || !["1", TELEGRAM_ATTACHMENT_REVISION].includes(match[1]!) || !ATTACHMENT_MODES.includes(match[2] as AttachmentMode) || Number(match[3]) > 1024) return undefined;
  return { mode: match[2] as AttachmentMode, count: Number(match[3]), keys: match[4]!, snapshot: match[5]!, artifact: match[6]!, revision: match[1]!, ...(match[7] ? { hint: match[7] } : {}) };
}
export function verifyTelegramSnapshot(facts: readonly ManifestFlatFile[], proof: unknown, target?: ObjectRef & { version: string }): boolean {
  if (!proof || typeof proof !== "object") return false;
  const candidate = proof as ArtifactProof;
  if (target) {
    const address = parseTelegramAttachment(target), version = readArtifactVersion(target.version);
    if (!address || address.original || !version || address.mode !== candidate.mode || version.mode !== candidate.mode || version.count !== candidate.count ||
        version.keys !== candidate.keys || version.snapshot !== candidate.snapshot || version.hint !== candidate.hint) return false;
    const donor = facts.find((fact) => parseTelegramAttachment(fact)?.key === address.key);
    if (!donor || donor.sourceVersion !== target.version || parseTelegramAttachment(donor)?.familyKey !== address.familyKey) return false;
  }
  if (!facts.length || facts.length !== candidate.count) return false;
  let occurrence: string | undefined;
  const artifacts: [string, string][] = [];
  for (const fact of facts) {
    const address = parseTelegramAttachment(fact), version = readArtifactVersion(fact.sourceVersion);
    if (!address || address.original || !version || !fact.contentHash || fact.unretrievableCode !== null || address.mode !== candidate.mode ||
        version.mode !== candidate.mode || version.count !== candidate.count || version.keys !== candidate.keys || version.snapshot !== candidate.snapshot || version.hint !== candidate.hint) return false;
    const prefix = telegramOccurrencePrefix(address);
    if (occurrence !== undefined && occurrence !== prefix) return false;
    occurrence = prefix; artifacts.push([address.key, version.artifact]);
  }
  artifacts.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return new Set(artifacts.map(([key]) => key)).size === artifacts.length &&
    digest(JSON.stringify(artifacts.map(([key]) => key))) === candidate.keys && digest(JSON.stringify(artifacts)) === candidate.snapshot;
}
export function verifyTelegramOccurrence(file: ObjectRef, occurrence: OccurrenceProof): boolean {
  const address = parseTelegramAttachment(file);
  return address !== undefined && address.chatId === occurrence.chatId && address.messageId === occurrence.messageId &&
    (occurrence.familyKey === null || address.familyKey === occurrence.familyKey);
}

export function verifyTelegramFileExclusion(observation: ObservedFileExclusion, facts: readonly ManifestFileFacts[]): boolean {
  const proof = observation.proof as { document?: unknown } | undefined;
  if (typeof proof?.document !== "string" || !observation.received || !observation.occurrence) return false;
  const opened = readMessageDocument(proof.document);
  if (!opened.ok || opened.document.media?.kind !== "document") return false;
  const media = opened.document.media, descriptor = media.descriptor;
  if (!descriptor || descriptor.file_unique_id !== observation.file.sourceObjectId ||
      (media.file_name || "attachment") !== observation.file.name || descriptor.mime_type !== observation.file.mime ||
      familyKeyOf(descriptor.file_unique_id) !== observation.occurrence.familyKey) return false;
  return observation.artifacts.every(ref => {
    const address = parseTelegramAttachment(ref);
    if (!address || !verifyTelegramOccurrence(ref, observation.occurrence!)) return false;
    if (address.original || attachmentKind(address.mode) !== "spreadsheet_tab") return true;
    const group = facts.filter(fact => { const other = parseTelegramAttachment(fact); return other?.mode === address.mode && !other.original; });
    return verifyTelegramSnapshot(group.map(fact => ({ ...fact, sizeBytes: null })), readArtifactVersion(group[0]?.sourceVersion ?? null));
  });
}
