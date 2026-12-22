import { classifyFile, processFile } from "../../../platform/file-content/index.js";
import { excludesHtmlFile } from "../../../platform/file-content/html-file-policy.js";
import { converterAccepts, type Converter } from "../../../platform/converter/index.js";
import type { Entity } from "../entity.js";
import type { HttpResponse } from "../transport.js";
import { DeferredFileMalformed, type DeferredFile } from "./deferred-file.js";
import { contentRecipe } from "./vendored-content.js";
import type { VendoredRaw } from "./vendored-normalizer.js";
import { vendoredTuple } from "./vendored-identity.js";
import type { ProviderObjectId } from "../provider-object-id.js";
import type { Unretrievable } from "../../vault/enumeration.js";
import { jsonHtmlCompatibility, normalizedMedia, strictUtf8, textAdmission } from "./vendored-text.js";

export type VendoredArtifact =
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "book"; readonly name: string; readonly sheets: readonly { readonly id: ProviderObjectId; readonly title: string }[] }
  | { readonly kind: "refused"; readonly refusal: Unretrievable; readonly ext?: "csv"; readonly storedPath?: string }
  | { readonly kind: "text"; readonly text: string; readonly media: "plain" | "html" }
  | { readonly kind: "csv"; readonly bytes: Uint8Array }
  | { readonly kind: "sheet"; readonly bytes: Uint8Array; readonly parentId: ProviderObjectId; readonly parentKind: string; readonly name: string };

/** Synthetic body filenames are not ordinary-file format evidence. */
export function vendoredResourceBody(parent: Entity<VendoredRaw>, file: DeferredFile): boolean {
  // Inline provider text was the vendored Outlook message body's; no adopted Source sends it now.
  if (file.content.kind === "inlineText") throw new DeferredFileMalformed();
  if (parent.sourceType === "onenote" && parent.raw.entityType === "OneNotePageFileEntity") {
    if (textAdmission(file.name, file.mime) !== "html") throw new DeferredFileMalformed();
    contentRecipe({ source: parent.sourceType, entityType: parent.raw.entityType, file, dump: parent.raw.dump, config: {} });
    return true;
  }
  return false;
}

/** One trusted file observation becomes canonical Entities; the Normalizer remains pure. */
export async function landVendoredFile(parent: Entity<VendoredRaw>, file: DeferredFile, input: {
  readonly signal: AbortSignal;
  readonly fetch: () => Promise<HttpResponse>;
  readonly converter?: Converter;
  readonly admit?: () => Promise<void>;
}): Promise<readonly Entity<VendoredRaw>[]> {
  input.signal.throwIfAborted();
  const resourceBody = vendoredResourceBody(parent, file);
  const refuse = (detail: string, code: Unretrievable["code"] = "refused_by_source"): readonly Entity<VendoredRaw>[] => [{ ...parent, raw: { ...parent.raw, artifact: { kind: "refused", refusal: { detail, code }, ...(textAdmission(file.name, file.mime) === "csv" ? { ext: "csv" as const } : {}) } } }];
  if (!resourceBody && excludesHtmlFile(file)) return refuse("HTML files are excluded from delivery");
  if (file.declaredSize !== undefined && file.declaredSize > 32 * 1024 * 1024) return refuse("the provider file exceeds 32 MiB", "too_large");
  let compatibility = jsonHtmlCompatibility(file.name, file.mime);
  const mime = normalizedMedia(file.mime);
  const legacyShape = converterAccepts({ name: file.name, mime });
  const textMode = textAdmission(file.name, file.mime);
  if (compatibility && !legacyShape && !textMode) return refuse("content is outside the supported format set");
  const classification = compatibility ? undefined : classifyFile({ name: file.name, mime: file.mime });
  if (classification?.kind === "refused") return refuse(classification.detail);
  const response = await input.fetch();
  input.signal.throwIfAborted();
  if (!resourceBody && excludesHtmlFile({ name: "", mime: response.headers["content-type"] })) return refuse("the content response is HTML rather than the admitted file");
  if (response.body.byteLength > 32 * 1024 * 1024) return refuse("the provider file exceeds 32 MiB", "too_large");
  compatibility ||= jsonHtmlCompatibility(file.name, response.headers["content-type"]);
  if (compatibility) {
    const responseMime = normalizedMedia(response.headers["content-type"]);
    if (responseMime && responseMime !== "application/octet-stream" && ((mime && mime !== "application/octet-stream" && responseMime !== mime) || (legacyShape && converterAccepts({ name: file.name, mime: responseMime }) !== legacyShape) || (textMode && textAdmission(file.name, responseMime) !== textMode))) return refuse("the content response media disagrees with the admitted format");
    if (textMode && !legacyShape) {
      const text = strictUtf8(response.body);
      if (text === undefined) return refuse("content is not UTF-8 text without NUL");
      return [{ ...parent, body: undefined, raw: { ...parent.raw, artifact: textMode === "csv" ? { kind: "csv", bytes: response.body } : { kind: "text", text, media: textMode } } }];
    }
  }
  const converter: Converter | undefined = input.converter ? { convert: async (request) => {
    await input.admit?.();
    return input.converter!.convert(request);
  } } : undefined;
  const converted = await processFile({ bytes: response.body, name: file.name, mime: file.mime, responseMime: response.headers["content-type"] }, converter);
  input.signal.throwIfAborted();
  if (converted.kind === "refused") return refuse(converted.detail, ["input_too_large", "output_too_large"].includes(converted.reason) ? "too_large" : "refused_by_source");
  if (classification?.kind === "binary" && classification.shape === "book" && (converted.format.kind !== "binary" || converted.format.shape !== "book")) return refuse("the content response did not establish a workbook inventory");
  if (converted.format.kind === "text") {
    const text = converted.artifacts[0]!.text;
    return [{ ...parent, body: undefined, raw: { ...parent.raw, artifact: converted.format.ext === "csv" ? { kind: "csv", bytes: Buffer.from(text) } : { kind: "text", text, media: "plain" } } }];
  }
  const shape = converted.format.shape;
  // Deferred identities retain their original restriction; the Converter wire permits these keys.
  if (converted.artifacts.some(artifact => /[\u0000-\u001f\u007f]/.test(artifact.key))) return refuse("converter: crashed");
  if (shape === "book") {
    let children: readonly Entity<VendoredRaw>[];
    try { children = converted.artifacts.map((artifact): Entity<VendoredRaw> => ({ ...parent,
      stableId: vendoredTuple("sheet", [parent.kind, parent.stableId, artifact.key]), kind: "spreadsheet_tab", title: artifact.title,
      body: undefined, raw: { ...parent.raw, artifact: { kind: "sheet", bytes: new TextEncoder().encode(artifact.text), parentId: parent.stableId, parentKind: parent.kind, name: file.name } },
    })); } catch { return refuse("the derived sheet identity exceeds supported bounds"); }
    return [{ ...parent, raw: { ...parent.raw, artifact: { kind: "book", name: file.name, sheets: children.map((child) => ({ id: child.stableId, title: child.title })) } } }, ...children];
  }
  return [{ ...parent, raw: { ...parent.raw, artifact: { kind: "markdown", text: converted.artifacts[0]!.text } } }];
}
