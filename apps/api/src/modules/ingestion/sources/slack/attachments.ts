import { ConverterRefused, ConverterUnavailable, converterAccepts, type Converter, type ConverterShape } from "../../../../platform/converter/index.js";
import { textAttachmentExtension, type AttachmentArtifacts, type TextAttachmentExtension } from "../text-attachments.js";
import { classifyFile, processFile } from "../../../../platform/file-content/index.js";
import { excludesHtmlFile } from "../../../../platform/file-content/html-file-policy.js";
import { MAX_RESPONSE_BYTES } from "../../transport.js";
import type { SourceSession } from "../../source-session.js";
import { SlackFileUnavailable } from "./errors.js";
import { slackFileAddress } from "./paths.js";
import { SlackApi, slackDownloadOrigin, type SlackEndpoints, type SlackFile } from "./slack-api.js";

export type SlackTextAttachmentExtension = TextAttachmentExtension | "csv";

function legacySlackTextAttachmentExtension(hint: { mime?: string; name: string }): SlackTextAttachmentExtension | undefined {
  if (!hint.name.toLowerCase().endsWith(".csv")) return textAttachmentExtension(hint);
  const mime = (hint.mime ?? "").split(";")[0]!.trim().toLowerCase();
  return ["", "application/octet-stream", "text/plain", "text/csv", "application/csv"].includes(mime) ? "csv" : undefined;
}

/** Non-excluded JSON/legacy hints keep Slack's old admission and byte handling. */
export function slackJsonHtmlCompatibility(name: string, mime?: string, responseMime?: string): boolean {
  return /\.(json|html|htm|xhtml)$/i.test(name) || [mime, responseMime].some((value) =>
    value?.split(";")[0]?.trim().toLowerCase().split("/")[1]?.split(/[+.-]/).some((part) => ["json", "html", "xhtml"].includes(part)));
}

function slackFileFormat(hint: { mime?: string; name: string }): { shape: ConverterShape; extension?: SlackTextAttachmentExtension } | undefined {
  if (excludesHtmlFile(hint)) return undefined;
  const legacyExtension = legacySlackTextAttachmentExtension(hint);
  if (slackJsonHtmlCompatibility(hint.name, hint.mime)) {
    const shape = legacyExtension ? "document" : converterAccepts({ name: hint.name, mime: hint.mime?.trim().toLowerCase() });
    return shape ? { shape, ...(legacyExtension ? { extension: legacyExtension } : {}) } : undefined;
  }
  const format = classifyFile(hint);
  return format.kind === "refused" ? undefined : format.kind === "binary" ? { shape: format.shape }
    : { shape: "document", extension: legacyExtension ?? format.ext };
}

export function slackTextAttachmentExtension(hint: { mime?: string; name: string }): SlackTextAttachmentExtension | undefined {
  return slackFileFormat(hint)?.extension;
}

export type SlackFileAdmission =
  | { kind: "admitted"; file: SlackFile; fileId: string; name: string; mime: string; shape: ConverterShape; extension?: SlackTextAttachmentExtension; url: string }
  | { kind: "excluded"; fileId: string; name: string; mime: string; reason: string; code: "unsupported_content" }
  | { kind: "pending" | "refused"; reason: string; code: string };

/** Wire metadata is never an authority for egress or a complete-empty book. */
export function admitSlackFile(file: SlackFile, endpoints: SlackEndpoints): SlackFileAdmission {
  const pending = (): SlackFileAdmission => ({ kind: "pending", code: "metadata_unavailable", reason: "Slack file metadata is unresolved" });
  const refused = (reason: string, code = "refused_by_source"): SlackFileAdmission => ({ kind: "refused", reason, code });
  if (!file || typeof file !== "object" || Array.isArray(file)) return pending();
  try { slackFileAddress(file.id!); } catch { return pending(); }
  if ((file.is_deleted !== undefined && typeof file.is_deleted !== "boolean") ||
      (file.is_tombstoned !== undefined && typeof file.is_tombstoned !== "boolean") ||
      (file.is_hidden_by_limit !== undefined && (!Number.isSafeInteger(file.is_hidden_by_limit) || file.is_hidden_by_limit < 0)) ||
      (file.date_delete !== undefined && (!Number.isSafeInteger(file.date_delete) || file.date_delete < 0)) ||
      (file.restriction_type !== undefined && ![0, 1].includes(file.restriction_type))) return pending();
  if (file.mode === "hidden_by_limit" || (file.is_hidden_by_limit ?? 0) > 0) return refused("Slack hides this file behind its history limit");
  if (file.is_deleted === true || file.is_tombstoned === true || (file.date_delete ?? 0) > 0) return refused("Slack marks this file as deleted");
  if (file.restriction_type === 1) return refused("Slack restricts access to this file");
  if ((file.name !== undefined && file.name !== null && typeof file.name !== "string") ||
      (file.mimetype !== undefined && file.mimetype !== null && typeof file.mimetype !== "string")) return pending();
  const name = file.name || file.id!;
  const mime = file.mimetype ?? "";
  const format = slackFileFormat({ mime, name });
  const extension = format?.extension;
  // shortcut: text snippets use metadata freshness like other uploads; add byte checks when edit freshness is required.
  if (file.is_external === true || (typeof file.external_type === "string" && file.external_type !== "") ||
      ["external", "post"].includes(file.mode ?? "") ||
      ["canvas", "list", "skill", "huddle_canvas", "post"].includes(file.filetype ?? "")) {
    return refused("Not a supported uploaded hosted file");
  }
  if ((file.mode !== "hosted" && file.mode !== "snippet") || file.is_external !== false ||
      (file.editable !== undefined && typeof file.editable !== "boolean") ||
      (file.filetype !== undefined && typeof file.filetype !== "string") ||
      (file.url_private_download !== undefined && typeof file.url_private_download !== "string") ||
      (file.url_private !== undefined && typeof file.url_private !== "string") ||
      (file.external_type !== undefined && typeof file.external_type !== "string") ||
      (file.file_access !== undefined && file.file_access !== "visible")) return pending();
  if (excludesHtmlFile({ name, mime })) return { kind: "excluded", fileId: file.id!, name, mime, reason: "not exported: format excluded", code: "unsupported_content" };
  if (!extension && (file.editable === true || file.mode === "snippet" || file.filetype === "snippet")) return refused("Not a supported uploaded hosted file");
  const shape = format?.shape;
  if (!shape && !file.name && (!mime || mime === "application/octet-stream")) return pending();
  if (!shape) return refused("Unsupported uploaded file format", "unsupported_content");
  if (file.size !== undefined && (!Number.isSafeInteger(file.size) || file.size < 0)) return pending();
  if (file.size !== undefined && file.size > MAX_RESPONSE_BYTES) return refused("Slack file exceeds the download byte limit", "too_large");
  const original = file.url_private_download || file.url_private;
  if (typeof original !== "string" || !original) return pending();
  // WHATWG URL repairs malformed slash/backslash authorities; validate the wire spelling first.
  const authority = /^https?:\/\/([^/?#\\]+)(?:[/?#]|$)/i.exec(original);
  if (!authority || authority[1]!.includes("@")) return refused("Slack file download address is not admitted");
  let url: URL;
  try { url = new URL(original); } catch { return refused("Slack file download address is not admitted"); }
  if (url.origin !== slackDownloadOrigin(endpoints) || url.username || url.password || original.includes("#")) {
    return refused("Slack file download address is not admitted");
  }
  return { kind: "admitted", file, fileId: file.id!, name, mime, shape, ...(extension ? { extension } : {}), url: url.toString() };
}

/** Resolve an ambiguous embedded observation once; complete hosted observations cost no info call. */
export async function resolveSlackFile(api: SlackApi, file: SlackFile, endpoints: SlackEndpoints): Promise<SlackFileAdmission> {
  let admission = admitSlackFile(file, endpoints);
  if (admission.kind !== "pending") return admission;
  try { slackFileAddress(file.id!); } catch { return admission; }
  const resolved = (await api.fileInfo(file.id!)).file;
  if (!resolved || resolved.id !== file.id) return admission;
  admission = admitSlackFile(resolved, endpoints);
  return admission;
}

export async function convertSlackFile(session: SourceSession, converter: Converter | undefined, admission: Extract<SlackFileAdmission, { kind: "admitted" }>): Promise<AttachmentArtifacts> {
  const response = await session.http().send({ method: "GET", url: admission.url });
  session.signal.throwIfAborted();
  if (excludesHtmlFile({ name: "", mime: response.headers["content-type"] })) {
    throw new SlackFileUnavailable("Slack download returned excluded HTML content", "refused_by_source");
  }
  if (slackJsonHtmlCompatibility(admission.name, admission.mime, response.headers["content-type"])) {
    const extension = legacySlackTextAttachmentExtension(admission);
    if (extension) return { artifacts: [{ key: "", title: "", ext: extension, text: response.body }] };
    const mime = admission.mime.trim().toLowerCase();
    if (!converterAccepts({ name: admission.name, mime })) throw new SlackFileUnavailable("Unsupported uploaded JSON/HTML file format", "unsupported_content");
    if (!converter) throw new ConverterUnavailable("no_socket");
    await session.admitWork();
    const result = await converter.convert({ bytes: response.body, mime, name: admission.name });
    if (result.kind === "refused") throw new ConverterRefused(result.reason);
    return result;
  }
  if (admission.extension && response.headers["content-type"] && classifyFile({ name: admission.name, mime: response.headers["content-type"] }).kind === "binary") {
    throw new SlackFileUnavailable("Slack file output kind changed");
  }
  await session.admitWork();
  const result = await processFile({ bytes: response.body, name: admission.name, mime: admission.mime, responseMime: response.headers["content-type"] }, converter);
  if (result.kind === "refused") {
    if (result.detail.startsWith("converter: ")) throw new ConverterRefused(result.reason);
    throw new SlackFileUnavailable(result.detail, result.reason === "input_too_large" || result.reason === "output_too_large" ? "too_large" : "refused_by_source");
  }
  return { artifacts: result.artifacts.map((artifact) => ({ ...artifact, ext: admission.extension ?? (admission.shape === "document" ? "md" : artifact.ext) })) };
}

export function requireSlackFile(admission: SlackFileAdmission): Extract<SlackFileAdmission, { kind: "admitted" }> {
  if (admission.kind !== "admitted") throw new SlackFileUnavailable(admission.reason, admission.code);
  return admission;
}
