import { fileMedia, type FileHint } from "./index.js";

/** Original ordinary-file metadata only; response MIME cannot authorize Manifest deletion. */
export function excludesHtmlFile(hint: FileHint): boolean {
  const media = fileMedia(hint.mime).media;
  return /\.(html|htm|xhtml)$/i.test(hint.name) || media === "text/html" || media === "application/xhtml+xml";
}

/** The deliberately narrower local transition: only the final saved filename's .html suffix. */
export function isSavedHtmlPath(path: string): boolean {
  return /\.html$/i.test(path.split("/").at(-1) ?? "");
}
