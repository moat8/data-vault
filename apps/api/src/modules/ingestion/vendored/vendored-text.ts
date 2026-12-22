import { fileMedia } from "../../../platform/file-content/index.js";
import { applicationText, textBasenames, textExtensions } from "../../../platform/file-content/formats.js";

/** Literal metadata cannot introduce HTML or Markdown structure. */
export function literalText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/[\\`*_[\]{}()#!|]/g, "\\$&");
}

/** Linear scan; hostile backtick runs cannot close the inert content fence. */
export function fencedText(text: string, language: string): string {
  let run = 0, max = 0;
  for (const char of text) { run = char === "`" ? run + 1 : 0; if (run > max) max = run; }
  const fence = "`".repeat(Math.max(3, max + 1));
  return `${fence}${language}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

/** JSON/HTML alone keep the deferred path's original admission and decoder. */
export function jsonHtmlCompatibility(name: string, mime: string | undefined): boolean {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const subtype = normalizedMedia(mime)?.split("/")[1];
  return ["json", "html", "htm", "xhtml"].includes(extension) || (subtype?.split(/[+.-]/).some((part) => ["json", "html", "xhtml"].includes(part)) ?? false);
}
export function normalizedMedia(value: string | undefined): string | undefined {
  const parsed = fileMedia(value);
  return parsed.invalid ? "invalid" : parsed.media;
}
export function textAdmission(name: string, mime: string | undefined): "plain" | "html" | "csv" | undefined {
  const media = normalizedMedia(mime);
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (media && media !== "application/octet-stream") {
    if (media === "text/html") return "html";
    if (media === "text/csv") return "csv";
    if (media.startsWith("text/") || media === "application/json" || (media.startsWith("application/") && media !== "application/yaml" && applicationText.has(media.slice(12)))) return "plain";
    return undefined;
  }
  if (!textExtensions.has(extension) && !["json", "html", "htm"].includes(extension) && !textBasenames.has(name)) return undefined;
  return extension === "csv" ? "csv" : ["html", "htm"].includes(extension) ? "html" : "plain";
}

export function strictUtf8(bytes: Uint8Array): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.includes("\0") ? undefined : text;
  } catch { return undefined; }
}
