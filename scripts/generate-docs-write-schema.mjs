import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";

const snapshot = await readFile(new URL("./schemas/google-docs-v1-20261028.json", import.meta.url));
const discovery = JSON.parse(snapshot);
assert.equal(discovery.id, "docs:v1");
assert.equal(discovery.revision, "20261028");
assert.equal(createHash("sha256").update(snapshot).digest("hex"), "0951d207617431f986b701345c296ebbfa4022192c989bdf74fb30056d86da28");
// Positive approved content/table/style/tab catalogue; comment/review workflows are separate.
const variants = [
  "addDocumentTab", "createDropdownDefinition", "createFooter", "createFootnote", "createHeader",
  "createNamedRange", "createParagraphBullets", "deleteContentRange", "deleteDropdownDefinition",
  "deleteFooter", "deleteHeader", "deleteNamedRange", "deleteParagraphBullets", "deletePositionedObject",
  "deleteTab", "deleteTableColumn", "deleteTableRow", "insertDate", "insertDropdown", "insertInlineImage",
  "insertPageBreak", "insertPerson", "insertRichLink", "insertSectionBreak", "insertTable", "insertTableColumn",
  "insertTableRow", "insertText", "mergeTableCells", "pinTableHeaderRows", "replaceAllText", "replaceImage",
  "replaceNamedRangeContent", "unmergeTableCells", "updateDocumentStyle", "updateDocumentTabProperties",
  "updateDropdownDefinitionProperties", "updateDropdownProperties", "updateNamedStyle", "updateParagraphStyle",
  "updateSectionStyle", "updateTableCellStyle", "updateTableColumnProperties", "updateTableRowStyle", "updateTextStyle",
];
const excluded = ["insertComment", "addCommentReply", "updateCommentPost", "deleteComment", "deleteCommentReply", "acceptSuggestion", "rejectSuggestion", "deleteSuggestion"];
assert.deepEqual([...variants, ...excluded].sort(), Object.keys(discovery.schemas.Request.properties).sort());

// Discovery omits protobuf oneofs/required fields; materialize the method reference constraints.
const required = {
  CreateDropdownDefinitionRequest: ["dropdownDefinition"], CreateFooterRequest: ["type"], CreateHeaderRequest: ["type"],
  CreateNamedRangeRequest: ["name", "range"], CreateParagraphBulletsRequest: ["range", "bulletPreset"],
  DeleteContentRangeRequest: ["range"], DeleteDropdownDefinitionRequest: ["dropdownDefinitionId"],
  DeleteFooterRequest: ["footerId"], DeleteHeaderRequest: ["headerId"], DeleteParagraphBulletsRequest: ["range"],
  DeletePositionedObjectRequest: ["objectId"], DeleteTabRequest: ["tabId"],
  DeleteTableColumnRequest: ["tableCellLocation"], DeleteTableRowRequest: ["tableCellLocation"],
  InsertDateRequest: ["dateElementProperties"], InsertDropdownRequest: ["dropdownDefinitionId"],
  InsertInlineImageRequest: ["uri"], InsertPersonRequest: ["personProperties"], InsertRichLinkRequest: ["richLinkProperties"],
  InsertTableRequest: ["rows", "columns"], InsertTableColumnRequest: ["tableCellLocation"], InsertTableRowRequest: ["tableCellLocation"],
  InsertTextRequest: ["text"], MergeTableCellsRequest: ["tableRange"], UnmergeTableCellsRequest: ["tableRange"],
  PinTableHeaderRowsRequest: ["tableStartLocation", "pinnedHeaderRowsCount"], ReplaceAllTextRequest: ["replaceText", "containsText"],
  ReplaceImageRequest: ["imageObjectId", "uri", "imageReplaceMethod"], ReplaceNamedRangeContentRequest: ["text"],
  UpdateDocumentStyleRequest: ["fields"], UpdateDocumentTabPropertiesRequest: ["tabProperties", "fields"],
  UpdateDropdownDefinitionPropertiesRequest: ["dropdownDefinitionId", "fields"], UpdateDropdownPropertiesRequest: ["dropdownId", "fields"],
  UpdateNamedStyleRequest: ["namedStyle", "fields"], UpdateParagraphStyleRequest: ["range", "fields"],
  UpdateSectionStyleRequest: ["range", "fields"], UpdateTableCellStyleRequest: ["fields"],
  UpdateTableColumnPropertiesRequest: ["tableStartLocation", "fields"], UpdateTableRowStyleRequest: ["tableStartLocation", "fields"],
  UpdateTextStyleRequest: ["range", "fields"], Location: ["index"], Range: ["startIndex", "endIndex"],
  TableCellLocation: ["tableStartLocation"], TableRange: ["tableCellLocation", "rowSpan", "columnSpan"],
  SubstringMatchCriteria: ["text"], PersonProperties: ["email"], RichLinkProperties: ["uri"],
  DateElementProperties: ["timestamp"], NamedStyle: ["namedStyleType"], WeightedFontFamily: ["fontFamily"],
  ParagraphBorder: ["color", "dashStyle", "width", "padding"],
};
const oneofs = {
  ...Object.fromEntries(["CreateFootnoteRequest", "InsertDateRequest", "InsertDropdownRequest", "InsertInlineImageRequest", "InsertPageBreakRequest", "InsertPersonRequest", "InsertRichLinkRequest", "InsertSectionBreakRequest", "InsertTableRequest", "InsertTextRequest"].map(name => [name, ["location", "endOfSegmentLocation"]])),
  DeleteNamedRangeRequest: ["name", "namedRangeId"], ReplaceNamedRangeContentRequest: ["namedRangeId", "namedRangeName"],
  UpdateTableCellStyleRequest: ["tableRange", "tableStartLocation"],
  Link: ["url", "headingId", "bookmarkId", "heading", "bookmark"],
};
const input = new Set();
function visit(name, seen, output = false) {
  if (seen.has(name)) return;
  seen.add(name);
  walk(discovery.schemas[name]);
  function walk(value) {
    if (!value || typeof value !== "object") return;
    if (value.$ref) visit(value.$ref, seen, output);
    for (const [key, child] of Object.entries(value)) {
      if (!output && (key.startsWith("suggested") || /Output only\.|read-only/i.test(child?.description ?? ""))) continue;
      walk(child);
    }
  }
}
for (const variant of variants) visit(discovery.schemas.Request.properties[variant].$ref, input);
const replyVariants = variants.filter(variant => discovery.schemas.Response.properties[variant]);
const output = new Set();
for (const variant of replyVariants) visit(discovery.schemas.Response.properties[variant].$ref, output, true);

function schema(value, name, output = false, key = "") {
  const registry = output ? "responses" : "requests";
  if (value.$ref) {
    if (!output && name === "DropdownOption" && key === "textStyle") {
      const properties = discovery.schemas.TextStyle.properties;
      return schema({type: "object", properties: {foregroundColor: properties.foregroundColor, backgroundColor: properties.backgroundColor}}, "DropdownOptionTextStyle");
    }
    if (!output && key === "color" && ["Background", "TableCellBorder"].includes(name)) return "z.strictObject({color: z.lazy(() => requests.Color!)})";
    if (!output && name === "TableColumnProperties" && key === "width") return 'z.strictObject({magnitude: z.number().min(5), unit: z.literal("PT").optional()})';
    if (!output && ["CreateFootnoteRequest", "InsertPageBreakRequest", "InsertSectionBreakRequest", "UpdateSectionStyleRequest"].includes(name) && ["location", "endOfSegmentLocation", "range"].includes(key)) {
      const target = discovery.schemas[value.$ref];
      return schema({...target, properties: {...target.properties, segmentId: {type: "string", enum: [""]}}}, value.$ref);
    }
    return `z.lazy(() => ${registry}.${value.$ref}!)`;
  }
  switch (value.type) {
    case "object": {
      const fields = Object.entries(value.properties ?? {}).filter(([key, field]) => output || (!key.startsWith("suggested") && !/Output only\.|read-only/i.test(field.description ?? ""))).sort(([a], [b]) => a.localeCompare(b, "en"));
      const group = oneofs[name];
      const object = selected => `z.${output ? "object" : "strictObject"}({${fields.filter(([key]) => !group || !group.includes(key) || key === selected).map(([key, field]) => `\n    ${JSON.stringify(key)}: ${schema(field, name, output, key)}${output ? ".nullable().optional()" : required[name]?.includes(key) || key === selected ? "" : ".optional()"},`).join("")}\n  })${output ? `.catchall(${value.additionalProperties ? schema(value.additionalProperties, "", true) : "z.json()"})` : value.additionalProperties ? `.catchall(${schema(value.additionalProperties, "", false)})` : ""}`;
      const result = !output && group ? `z.union([${(name === "Link" ? [undefined, ...group] : group).map(object).join(",\n")}])` : object();
      return !output && name === "Range" ? `${result}.refine(value => value.endIndex >= value.startIndex)` : result;
    }
    case "array": return `z.array(${schema(value.items, "", output)})${!output && key === "options" ? ".min(2).max(50)" : !output && name === "SectionStyle" && key === "columnProperties" ? ".max(3)" : ""}`;
    case "string": {
      if (value.enum) return `z.enum(${JSON.stringify(value.enum.filter((_entry, index) => output || !/Output only\.|must not be used/i.test(value.enumDescriptions?.[index] ?? "")))})`;
      if (!output && name === "CreateNamedRangeRequest" && key === "name") return "z.string().min(1).max(256)";
      if (!output && name === "DropdownDefinition" && key === "dropdownDefinitionId") return String.raw`z.string().regex(/^kix\.[a-zA-Z0-9_-]{2,14}$/)`;
      if (!output && name === "DropdownOption" && key === "optionId") return String.raw`z.string().regex(/^dropdownItem\.[a-zA-Z0-9_-]{2,14}$/)`;
      if (!output && name === "WeightedFontFamily" && key === "fontFamily") return "z.string().min(1)";
      if (!output && value.format === "google-datetime") return "z.iso.datetime({offset: true})";
      if (!output && ["InsertInlineImageRequest", "ReplaceImageRequest"].includes(name) && key === "uri") return "z.string().max(2048).refine(value => new TextEncoder().encode(value).length <= 2048)";
      return key === "fields" ? "z.string().min(1).max(8192).refine(value => new TextEncoder().encode(value).length <= 8192)" : "z.string()";
    }
    case "integer": return name === "WeightedFontFamily" && key === "weight" && !output ? "z.int32().min(100).max(900).multipleOf(100)" : `z.int32()${!output && ["index", "startIndex", "endIndex", "rowIndex", "columnIndex", "pinnedHeaderRowsCount"].includes(key) ? ".nonnegative()" : !output && ["rows", "columns", "rowSpan", "columnSpan"].includes(key) ? ".positive()" : ""}`;
    case "number": return name === "RgbColor" && !output ? "z.number().min(0).max(1)" : "z.number()";
    case "boolean": return "z.boolean()";
    default: throw new Error(`Unsupported discovery type: ${value.type}`);
  }
}
const result = `// Generated by scripts/generate-docs-write-schema.mjs; Google Docs v1 revision20261028.
// Snapshot SHA256 ${createHash("sha256").update(snapshot).digest("hex")}; closed native write inputs, additive JSON replies.
import { z } from "zod";

const requests: Record<string, z.ZodType> = {
${[...input].sort().map(name => `  ${name}: ${schema(discovery.schemas[name], name)},`).join("\n")}
};
const responses: Record<string, z.ZodType> = {
${[...output].sort().map(name => `  ${name}: ${schema(discovery.schemas[name], name, true)},`).join("\n")}
};
export const docsRequestSchema = z.union([
${variants.map(variant => `  z.strictObject({${variant}: z.lazy(() => requests.${discovery.schemas.Request.properties[variant].$ref}!)}),`).join("\n")}
]);
export const docsReplySchema = z.object({
${replyVariants.map(variant => `  ${variant}: z.lazy(() => responses.${discovery.schemas.Response.properties[variant].$ref}!).optional(),`).join("\n")}
}).catchall(z.json());
`;
assert.equal(variants.length, 45);
assert.ok(input.size > 60 && output.size > 10);
await writeFile(new URL("../apps/api/src/modules/ingestion/sources/google-drive/docs-write.generated.ts", import.meta.url), result);
