import { Logger } from "@nestjs/common";
import { ConverterUnavailable, type Converter, type ConvertedArtifact, type ConverterShape, type RefusalReason } from "../converter/index.js";
import { applicationText, binaryFormats, csvMediaTypes, textBasenames, textExtensions } from "./formats.js";

export type FileHint = { readonly name: string; readonly mime?: string; readonly charset?: string };
export type FileFormat =
  | { readonly kind: "binary"; readonly mime: string; readonly extension: string; readonly shape: ConverterShape; readonly code: number }
  | { readonly kind: "text"; readonly ext: "md" | "txt" | "csv" };
export type FileRefusal = { readonly kind: "refused"; readonly reason: RefusalReason; readonly detail: string };
export type FileArtifact = Omit<ConvertedArtifact, "ext"> & { readonly ext: "md" | "txt" | "csv" };
export type ProcessedFile = { readonly kind: "processed"; readonly format: FileFormat; readonly artifacts: readonly FileArtifact[] };
const logger = new Logger("FileContent");
const INPUT_LIMIT = 32 * 1024 * 1024;
const OUTPUT_LIMIT = 64 * 1024 * 1024;
const refused = (detail: string, reason: RefusalReason = "unsupported_content"): FileRefusal => ({ kind: "refused", reason, detail });
const TOKEN = "[a-zA-Z0-9!#$%&'*+.^_`|~-]+";
const MEDIA_SYNTAX = new RegExp(`^${TOKEN}/${TOKEN}(?:\\s*;\\s*${TOKEN}=(?:${TOKEN}|"[^"\\r\\n]*"))*$`);
const GENERIC_MEDIA = ["application/octet-stream", "application/force-download"];
const genericMedia = (media: string | undefined): boolean => GENERIC_MEDIA.includes(media ?? "");

export function fileMedia(value: string | undefined): { readonly media?: string; readonly charsets: readonly string[]; readonly invalid?: true } {
  if (!value) return { charsets: [] };
  if (!MEDIA_SYNTAX.test(value.trim())) return { invalid: true, charsets: [] };
  const parameters = [...value.matchAll(new RegExp(`;\\s*(${TOKEN})=(?:"([^"\\r\\n]*)"|(${TOKEN}))`, "g"))];
  return { media: value.split(";")[0]!.trim().toLowerCase(), charsets: parameters.filter((match) => match[1]!.toLowerCase() === "charset").map((match) => (match[2] ?? match[3])!) };
}
function nameFormat(name: string): FileFormat | undefined {
  const binary = binaryFormats.find((format) => name.toLowerCase().endsWith(`.${format.extension}`));
  if (binary) return { kind: "binary", ...binary };
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return textExtensions.has(extension) || textBasenames.has(name) ? { kind: "text", ext: extension === "csv" ? "csv" : ["md", "markdown"].includes(extension) ? "md" : "txt" } : undefined;
}
function diagnostic(hint: FileHint, outcome: string): void {
  logger.warn({ mime: hint.mime, extension: hint.name.includes(".") ? hint.name.slice(hint.name.lastIndexOf(".")).slice(0, 64) : "", outcome });
}
/** Listing-time policy only; bytes still have to pass processFile or the contained Converter. */
export function classifyFile(hint: FileHint): FileFormat | FileRefusal {
  const parsed = fileMedia(hint.mime);
  if (parsed.invalid || parsed.media?.split("/").includes("*")) { diagnostic(hint, "refused: invalid MIME"); return refused("invalid MIME"); }
  const fallback = nameFormat(hint.name);
  if (!parsed.media || genericMedia(parsed.media)) return fallback ?? refused("content is outside the supported format set");
  const binary = binaryFormats.find((format) => format.mime === parsed.media || format.aliases?.includes(parsed.media!));
  const selected: FileFormat | undefined = binary ? { kind: "binary", ...binary }
    : csvMediaTypes.has(parsed.media) ? { kind: "text", ext: "csv" }
    : parsed.media !== "text/html" && parsed.media !== "text/json" && (parsed.media.startsWith("text/") || parsed.media.startsWith("application/") && applicationText.has(parsed.media.slice(12)))
      ? { kind: "text", ext: parsed.media === "text/markdown" ? "md" : "txt" } : undefined;
  if ((!fallback && selected && hint.name.includes(".")) || (fallback && (!selected || fallback.kind !== selected.kind || (fallback.kind === "binary" && selected.kind === "binary" && fallback.code !== selected.code) || (fallback.kind === "text" && selected.kind === "text" && fallback.ext !== selected.ext)))) diagnostic(hint, selected ? `selected ${parsed.media}` : "refused: unsupported MIME");
  return selected ?? refused("unsupported concrete MIME");
}

function decodedText(bytes: Uint8Array, charsets: readonly string[]): string | FileRefusal {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "utf-8"
    : bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : undefined;
  try {
    const encodings = charsets.map((charset) => new TextDecoder(charset, { fatal: true }).encoding);
    if (new Set(encodings).size > 1 || bom && encodings.some((encoding) => encoding !== bom)) return refused("conflicting charset/BOM", "malformed");
    const text = new TextDecoder(encodings[0] ?? bom ?? "utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes("\0")) return refused("content is not text without NUL", "malformed");
    if (Buffer.byteLength(text) > OUTPUT_LIMIT) return refused("UTF-8 output exceeds 64 MiB", "output_too_large");
    return text;
  } catch (error) {
    return refused(error instanceof RangeError ? "unsupported charset" : "malformed text for declared encoding", "malformed");
  }
}

/** Acquisition, JSON/HTML compatibility, presentation and placement remain with the Source. */
export async function processFile(input: FileHint & { readonly bytes: Uint8Array; readonly responseMime?: string }, converter?: Converter): Promise<ProcessedFile | FileRefusal> {
  if (input.bytes.byteLength > INPUT_LIMIT) return refused("input exceeds 32 MiB", "input_too_large");
  const metadata = fileMedia(input.mime), response = fileMedia(input.responseMime);
  const selectionMime = !metadata.invalid && (!metadata.media || genericMedia(metadata.media)) && response.media && !genericMedia(response.media) ? input.responseMime : input.mime;
  const format = classifyFile({ name: input.name, mime: selectionMime });
  if (format.kind === "refused") return format;
  let selected = format;
  if (input.responseMime && !genericMedia(response.media)) {
    const responseFormat = classifyFile({ name: input.name, mime: input.responseMime });
    if (responseFormat.kind === "refused") return responseFormat;
    const sameBinary = format.kind === "binary" && responseFormat.kind === "binary" && format.code === responseFormat.code;
    const sameCsv = format.kind === "text" && format.ext === "csv" && responseFormat.kind === "text" && responseFormat.ext === "csv";
    const differentMedia = metadata.media && !genericMedia(metadata.media) && response.media !== metadata.media;
    if (differentMedia && !sameBinary && !sameCsv) return refused("the content response media disagrees with the admitted format");
    selected = responseFormat;
  }
  if (selected.kind === "text") {
    const text = decodedText(input.bytes, [...metadata.charsets, ...response.charsets, ...(input.charset === undefined ? [] : [input.charset])]);
    return typeof text === "string" ? { kind: "processed", format: selected, artifacts: [{ key: "", title: "", ext: selected.ext, text }] } : text;
  }
  if (!converter) throw new ConverterUnavailable("no_socket");
  const result = await converter.convert({ name: input.name, mime: selected.mime, bytes: input.bytes });
  if (result.kind === "refused") return refused(`converter: ${result.reason}`, result.reason);
  return validArtifacts(result.artifacts, selected.shape) ? { kind: "processed", format: selected, artifacts: result.artifacts } : refused("converter: crashed", "crashed");
}

function validArtifacts(artifacts: readonly ConvertedArtifact[], shape: ConverterShape): boolean {
  if (!artifacts.length || artifacts.length > 1024 || (shape === "document" && artifacts.length !== 1)) return false;
  const keys = new Set<string>();
  let textBytes = 0;
  for (const artifact of artifacts) {
    if (typeof artifact.key !== "string" || typeof artifact.title !== "string" || typeof artifact.text !== "string") return false;
    for (const value of [artifact.key, artifact.title, artifact.text]) if (Buffer.from(value).toString("utf8") !== value) return false;
    if (Buffer.byteLength(artifact.key) > 1024 || Buffer.byteLength(artifact.title) > 1024 || keys.has(artifact.key)) return false;
    if (artifact.ext !== (shape === "book" ? "csv" : "md") || (shape === "document" && (artifact.key !== "" || artifact.title !== ""))) return false;
    textBytes += Buffer.byteLength(artifact.text); if (textBytes > OUTPUT_LIMIT) return false;
    keys.add(artifact.key);
  }
  return true;
}
