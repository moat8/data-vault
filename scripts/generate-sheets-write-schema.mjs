import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

// Offline materialization; the reviewed discovery snapshot never changes the runtime catalogue.
const bytes = await readFile(new URL("./schemas/google-sheets-v4-20261028.json", import.meta.url));
const hash = createHash("sha256").update(bytes).digest("hex");
assert.equal(hash, "f1d01ea0b50e2319d32ff05318a8cc711535a814b6bf9ea53fad1ce2d8ec7bcc");
const discovery = JSON.parse(bytes);
assert.equal(discovery.id, "sheets:v4");
assert.equal(discovery.revision, "20261028");

// Positive catalogue from the approved v4 reference, not an automatic upstream union.
const variants = [
  "addBanding", "addChart", "addCommentReply", "addConditionalFormatRule", "addDimensionGroup", "addFilterView", "addNamedRange", "addProtectedRange", "addSheet", "addSlicer", "addTable",
  "appendCells", "appendDimension", "autoFill", "autoResizeDimensions", "clearBasicFilter", "copyPaste", "createDeveloperMetadata", "cutPaste",
  "deleteBanding", "deleteComment", "deleteCommentReply", "deleteConditionalFormatRule", "deleteDeveloperMetadata", "deleteDimension", "deleteDimensionGroup", "deleteDuplicates", "deleteEmbeddedObject", "deleteFilterView", "deleteNamedRange", "deleteProtectedRange", "deleteRange", "deleteSheet", "deleteTable",
  "duplicateFilterView", "duplicateSheet", "findReplace", "insertComment", "insertDimension", "insertRange", "mergeCells", "moveDimension", "pasteData", "randomizeRange", "repeatCell", "setBasicFilter", "setDataValidation", "sortRange", "textToColumns", "trimWhitespace", "unmergeCells",
  "updateBanding", "updateBorders", "updateCells", "updateChartSpec", "updateCommentPost", "updateConditionalFormatRule", "updateDeveloperMetadata", "updateDimensionGroup", "updateDimensionProperties", "updateEmbeddedObjectBorder", "updateEmbeddedObjectPosition", "updateFilterView", "updateNamedRange", "updateProtectedRange", "updateSheetProperties", "updateSlicerSpec", "updateSpreadsheetProperties", "updateTable",
];
const excluded = ["addDataSource", "updateDataSource", "deleteDataSource", "refreshDataSource", "cancelDataSourceRefresh"];
assert.deepEqual([...variants, ...excluded].sort(), Object.keys(discovery.schemas.Request.properties).sort());
assert.equal(variants.length, 69);

// Discovery omits required fields and protobuf oneofs; pin those native method constraints here.
const required = {
  AddBandingRequest: ["bandedRange"], AddChartRequest: ["chart"], AddCommentReplyRequest: ["commentId", "post"], AddConditionalFormatRuleRequest: ["index", "rule"], AddDimensionGroupRequest: ["range"], AddFilterViewRequest: ["filter"], AddNamedRangeRequest: ["namedRange"], AddProtectedRangeRequest: ["protectedRange"], AddSlicerRequest: ["slicer"], AddTableRequest: ["table"],
  AppendCellsRequest: ["rows", "fields"], AppendDimensionRequest: ["sheetId", "dimension", "length"], ClearBasicFilterRequest: ["sheetId"], CopyPasteRequest: ["source", "destination", "pasteType"], CreateDeveloperMetadataRequest: ["developerMetadata"], CutPasteRequest: ["source", "destination", "pasteType"],
  DeleteBandingRequest: ["bandedRangeId"], DeleteCommentRequest: ["commentId"], DeleteCommentReplyRequest: ["commentId", "postId"], DeleteConditionalFormatRuleRequest: ["sheetId", "index"], DeleteDeveloperMetadataRequest: ["dataFilter"], DeleteDimensionRequest: ["range"], DeleteDimensionGroupRequest: ["range"], DeleteDuplicatesRequest: ["range"], DeleteEmbeddedObjectRequest: ["objectId"], DeleteFilterViewRequest: ["filterId"], DeleteNamedRangeRequest: ["namedRangeId"], DeleteProtectedRangeRequest: ["protectedRangeId"], DeleteRangeRequest: ["range", "shiftDimension"], DeleteSheetRequest: ["sheetId"], DeleteTableRequest: ["tableId"], DuplicateFilterViewRequest: ["filterId"], DuplicateSheetRequest: ["sourceSheetId"],
  FindReplaceRequest: ["find", "replacement"], InsertCommentRequest: ["coordinate", "content"], InsertDimensionRequest: ["range"], InsertRangeRequest: ["range", "shiftDimension"], MergeCellsRequest: ["range", "mergeType"], MoveDimensionRequest: ["source", "destinationIndex"], PasteDataRequest: ["coordinate", "data", "type"], RandomizeRangeRequest: ["range"], RepeatCellRequest: ["range", "cell", "fields"], SetBasicFilterRequest: ["filter"], SetDataValidationRequest: ["range"], SortRangeRequest: ["range", "sortSpecs"], TextToColumnsRequest: ["source", "delimiterType"], TrimWhitespaceRequest: ["range"], UnmergeCellsRequest: ["range"],
  UpdateBandingRequest: ["bandedRange", "fields"], UpdateBordersRequest: ["range"], UpdateCellsRequest: ["fields"], UpdateChartSpecRequest: ["chartId", "spec"], UpdateCommentPostRequest: ["commentId", "postId", "content"], UpdateConditionalFormatRuleRequest: ["index"], UpdateDeveloperMetadataRequest: ["dataFilters", "developerMetadata", "fields"], UpdateDimensionGroupRequest: ["dimensionGroup", "fields"], UpdateDimensionPropertiesRequest: ["properties", "fields"], UpdateEmbeddedObjectBorderRequest: ["objectId", "border", "fields"], UpdateEmbeddedObjectPositionRequest: ["objectId", "newPosition"], UpdateFilterViewRequest: ["filter", "fields"], UpdateNamedRangeRequest: ["namedRange", "fields"], UpdateProtectedRangeRequest: ["protectedRange", "fields"], UpdateSheetPropertiesRequest: ["properties", "fields"], UpdateSlicerSpecRequest: ["slicerId", "spec", "fields"], UpdateSpreadsheetPropertiesRequest: ["properties", "fields"], UpdateTableRequest: ["table", "fields"],
  DimensionRange: ["sheetId", "dimension"], SourceAndDestination: ["source", "dimension", "fillLength"], NamedRange: ["name", "range"], DeveloperMetadata: ["metadataKey", "visibility", "location"], BooleanCondition: ["type"], DataValidationRule: ["condition"],
};
const oneofs = {
  AutoFillRequest: ["range", "sourceAndDestination"], AutoResizeDimensionsRequest: ["dimensions", "dataSourceSheetDimensions"], UpdateCellsRequest: ["start", "range"], FindReplaceRequest: ["range", "sheetId", "allSheets"], UpdateConditionalFormatRuleRequest: ["rule", "newIndex"], UpdateDimensionPropertiesRequest: ["range", "dataSourceSheetRange"], PasteDataRequest: ["delimiter", "html"],
  ExtendedValue: ["numberValue", "stringValue", "boolValue", "formulaValue"], ColorStyle: ["rgbColor", "themeColor"], ConditionValue: ["relativeDate", "userEnteredValue"], EmbeddedObjectPosition: ["sheetId", "overlayPosition", "newSheet"], ChartData: ["sourceRange", "columnReference"], DataFilter: ["a1Range", "gridRange", "developerMetadataLookup"], DeveloperMetadataLocation: ["spreadsheet", "sheetId", "dimensionRange"], PivotGroupRule: ["histogramRule", "dateTimeRule", "manualRule"], ConditionalFormatRule: ["booleanRule", "gradientRule"],
  ChartSpec: ["basicChart", "pieChart", "bubbleChart", "candlestickChart", "orgChart", "histogramChart", "waterfallChart", "treemapChart", "scorecardChart"],
  FilterView: ["range", "namedRangeId", "tableId"], ProtectedRange: ["range", "namedRangeId", "tableId"], BasicFilter: ["range", "tableId"], PivotTable: ["source", "dataSourceId"],
  Chip: ["personProperties", "richLinkProperties"], TextRotation: ["angle", "vertical"], SortSpec: ["dimensionIndex", "dataSourceColumnReference"], FilterSpec: ["columnIndex", "dataSourceColumnReference"],
  PivotFilterSpec: ["columnOffsetIndex", "dataSourceColumnReference"], PivotGroup: ["sourceColumnOffset", "dataSourceColumnReference"], PivotValue: ["sourceColumnOffset", "formula", "dataSourceColumnReference"], ChartGroupRule: ["histogramRule", "dateTimeRule"],
};
const patchTargets = {
  "UpdateDeveloperMetadataRequest.developerMetadata": [], "UpdateNamedRangeRequest.namedRange": ["namedRangeId"],
  "UpdateSheetPropertiesRequest.properties": ["sheetId"], "UpdateBandingRequest.bandedRange": ["bandedRangeId"],
  "UpdateTableRequest.table": ["tableId"], "UpdateFilterViewRequest.filter": ["filterViewId"],
  "UpdateProtectedRangeRequest.protectedRange": ["protectedRangeId"],
};

function replyUnion(properties, group = Object.keys(properties)) {
  return {anyOf: [undefined, ...group].map(selected => ({
    type: "object",
    properties: Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, group.includes(key) && key !== selected ? false : value])),
    additionalProperties: true,
    ...(selected ? {required: [selected]} : {}),
  }))};
}

function materialize(root, mode) {
  const definitions = {};
  function convert(value, name = "", key = "") {
    if (value.$ref) {
      const patch = mode === "request" ? patchTargets[`${name}.${key}`] : undefined;
      const ref = patch ? `${value.$ref}Patch` : value.$ref;
      if (!Object.hasOwn(definitions, ref)) {
        definitions[ref] = {};
        definitions[ref] = convert(discovery.schemas[value.$ref], value.$ref);
        if (patch) {
          for (const schema of definitions[ref].anyOf ?? [definitions[ref]]) schema.required = [...new Set([...schema.required.filter(field => !required[value.$ref]?.includes(field)), ...patch])];
        }
      }
      return {$ref: `#/$defs/${ref}`};
    }
    const schema = {type: value.type};
    if (value.type === "object") {
      const fields = Object.entries(value.properties ?? {}).filter(([field, child]) => mode === "reply" || ((!child.readOnly && !/Output only\.|This field is read-only\./i.test(child.description ?? "") || mode === "request" && name === "ProtectedRange" && field === "protectedRangeId") && !(mode === "create" && ["developerMetadata", "dataSources", "dataSourceSchedules", "refreshSchedules", "dataSourceTable", "dataSourceChartProperties", "dataSourceId", "commentAnchors"].includes(field))));
      schema.properties = Object.fromEntries(fields.sort(([a], [b]) => a.localeCompare(b, "en")).map(([field, child]) => [field, convert(child, name, field)]));
      schema.additionalProperties = value.additionalProperties ? convert(value.additionalProperties) : mode === "reply";
      if (mode === "reply" && name === "UpdateConditionalFormatRuleResponse") return replyUnion(schema.properties, ["oldRule", "oldIndex"]);
      if (mode !== "reply") {
        schema.required = fields.filter(([field, child]) => required[name]?.includes(field) || /^Required\./.test(child.description ?? "")).map(([field]) => field);
        const group = oneofs[name]?.filter(field => Object.hasOwn(schema.properties, field));
        if (group) {
          const choices = group.map(field => ({...schema, properties: Object.fromEntries(Object.entries(schema.properties).filter(([key]) => !group.includes(key) || key === field)), required: [...schema.required, field]}));
          if (!name.endsWith("Request") && !["DataFilter", "DeveloperMetadataLocation", "ConditionValue", "EmbeddedObjectPosition", "PivotValue", "ChartSpec", "ChartData", "ConditionalFormatRule"].includes(name)) choices.unshift({...schema, properties: Object.fromEntries(Object.entries(schema.properties).filter(([key]) => !group.includes(key)))});
          return {anyOf: choices};
        }
      }
    }
    if (value.type === "array") {
      schema.items = convert(value.items);
      if (mode !== "reply" && ["requests", "ranges", "data", "dataFilters"].includes(key)) Object.assign(schema, {minItems: 1, maxItems: 100});
    }
    if (value.enum) schema.enum = value.enum.filter((entry, index) => mode === "reply" || (!(mode === "create" && entry === "DATA_SOURCE") && !/do not use|must not be used/i.test(value.enumDescriptions?.[index] ?? "")));
    if (value.type === "integer") Object.assign(schema, {minimum: mode !== "reply" && !["offsetXPixels", "offsetYPixels"].includes(key) && /(?:Id|Index|Count|Size|Pixels|Span)$/.test(key) ? 0 : -2147483648, maximum: 2147483647});
    if (mode !== "reply" && name === "TextRotation" && key === "angle") Object.assign(schema, {minimum: -90, maximum: 90});
    if (mode !== "reply" && name === "Color" && value.type === "number") Object.assign(schema, {minimum: 0, maximum: 1});
    if (mode !== "reply" && value.format === "google-fieldmask") Object.assign(schema, {minLength: 1, maxLength: 8192});
    if (mode !== "reply" && ["InsertCommentRequest", "UpdateCommentPostRequest", "Post"].includes(name) && ["content", "assigneeEmail", "assigneeEmailAddress"].includes(key)) Object.assign(schema, {maxLength: 2048, ...(key === "content" && name !== "Post" ? {minLength: 1} : {})});
    assert.ok(["object", "array", "string", "number", "integer", "boolean"].includes(value.type), `Unsupported type ${value.type}`);
    return schema;
  }
  const result = convert(root);
  return {...result, $defs: Object.fromEntries(Object.entries(definitions).sort(([a], [b]) => a.localeCompare(b, "en")))};
}

const create = materialize({type: "object", properties: {
  properties: {$ref: "SpreadsheetProperties"}, sheets: {type: "array", items: {$ref: "Sheet"}}, namedRanges: {type: "array", items: {$ref: "NamedRange"}},
}}, "create");
const request = materialize({type: "object", properties: Object.fromEntries(variants.map(variant => [variant, discovery.schemas.Request.properties[variant]]))}, "request");
const requestProperties = request.properties;
delete request.type; delete request.properties; delete request.additionalProperties; delete request.required;
request.anyOf = variants.map(variant => ({type: "object", properties: {[variant]: requestProperties[variant]}, required: [variant], additionalProperties: false}));
const replyResource = materialize({type: "object", properties: Object.fromEntries(variants.filter(variant => discovery.schemas.Response.properties[variant]).map(variant => [variant, discovery.schemas.Response.properties[variant]]))}, "reply");
// Known replies for excluded requests are forbidden, not arbitrary additive fields.
const replyProperties = Object.fromEntries(Object.keys(discovery.schemas.Response.properties).map(key => [key, replyResource.properties[key] ?? false]));
const reply = {...replyUnion(replyProperties, Object.keys(replyResource.properties)), $defs: replyResource.$defs};
const print = (name, schema) => `export const ${name}: z.core.JSONSchema.JSONSchema = {\n  ...${JSON.stringify(Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "$defs")))},\n  $defs: {\n${Object.entries(schema.$defs).map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)},`).join("\n")}\n  },\n};\n`;
await writeFile(new URL("../apps/api/src/modules/ingestion/sources/google-drive/sheets-write.generated.ts", import.meta.url),
  `// Generated by scripts/generate-sheets-write-schema.mjs; do not edit.\n// Google Sheets v4 revision 20261028; snapshot SHA256 ${hash}.\nimport type { z } from "zod";\n${print("sheetsCreateJsonSchema", create)}${print("sheetsRequestJsonSchema", request)}${print("sheetsReplyJsonSchema", reply)}`);
