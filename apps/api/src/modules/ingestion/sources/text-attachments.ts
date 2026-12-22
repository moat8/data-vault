import type { ConvertedArtifact } from "../../../platform/converter/index.js";

export type TextAttachmentExtension = "md" | "txt";
/** Original text bytes avoid a lossy encoding round-trip; converted artifacts are UTF-8 strings. */
export interface AttachmentArtifacts {
  readonly artifacts: readonly (Omit<ConvertedArtifact, "ext" | "text"> & {
    ext: "md" | "csv" | "txt";
    text: string | Uint8Array;
  })[];
}

export function textAttachmentExtension(hint: { mime?: string; name: string }): TextAttachmentExtension | undefined {
  const name = hint.name.toLowerCase();
  const extension = name.endsWith(".md") ? "md" : name.endsWith(".txt") ? "txt" : undefined;
  const mime = (hint.mime ?? "").split(";")[0]!.trim().toLowerCase();
  return extension && ["", "application/octet-stream", "text/plain", "text/markdown"].includes(mime) ? extension : undefined;
}
