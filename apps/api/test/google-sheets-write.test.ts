import "reflect-metadata";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { googleDriveSource } from "../src/modules/ingestion/sources/google-drive/google-drive.js";

const create = googleDriveSource.operations!["spreadsheets.create"]!;
const batch = googleDriveSource.operations!["spreadsheets.batchUpdate"]!;
const range = {sheetId: 42, startRowIndex: 0, endRowIndex: 3, startColumnIndex: 0, endColumnIndex: 2};
const dimension = {sheetId: 42, dimension: "ROWS", startIndex: 0, endIndex: 3};
const coordinate = {sheetId: 42, rowIndex: 0, columnIndex: 0};

it("accepts every agreed native v4 request variant, including patch-shaped resources", () => {
  const requests = [
    {addBanding: {bandedRange: {range, rowProperties: {headerColor: {red: 1}}}}},
    {addChart: {chart: {spec: {basicChart: {chartType: "COLUMN"}}, position: {overlayPosition: {anchorCell: coordinate}}}}},
    {addCommentReply: {commentId: "comment-1", post: {content: "Reply"}}},
    {addConditionalFormatRule: {index: 0, rule: {ranges: [range], booleanRule: {condition: {type: "NOT_BLANK"}, format: {textFormat: {bold: true}}}}}},
    {addDimensionGroup: {range: dimension}}, {addFilterView: {filter: {range}}},
    {addNamedRange: {namedRange: {name: "Native", range}}},
    {addProtectedRange: {protectedRange: {range, warningOnly: true}}}, {addSheet: {}},
    {addSlicer: {slicer: {spec: {dataRange: range, columnIndex: 0}, position: {overlayPosition: {anchorCell: coordinate}}}}},
    {addTable: {table: {range}}}, {appendCells: {sheetId: 42, rows: [{values: [{userEnteredValue: {numberValue: 1}}]}], fields: "userEnteredValue"}},
    {appendDimension: {sheetId: 42, dimension: "ROWS", length: 2}}, {autoFill: {sourceAndDestination: {source: range, dimension: "ROWS", fillLength: -2}}},
    {autoResizeDimensions: {dimensions: dimension}}, {clearBasicFilter: {sheetId: 42}},
    {copyPaste: {source: range, destination: range, pasteType: "PASTE_VALUES"}},
    {createDeveloperMetadata: {developerMetadata: {metadataKey: "my_property", metadataValue: "myProperty", visibility: "DOCUMENT", location: {sheetId: 42}}}},
    {cutPaste: {source: range, destination: coordinate, pasteType: "PASTE_NORMAL"}},
    {deleteBanding: {bandedRangeId: 1}}, {deleteComment: {commentId: "comment-1"}}, {deleteCommentReply: {commentId: "comment-1", postId: "post-1"}},
    {deleteConditionalFormatRule: {sheetId: 42, index: 0}}, {deleteDeveloperMetadata: {dataFilter: {developerMetadataLookup: {metadataKey: "native"}}}},
    {deleteDimension: {range: dimension}}, {deleteDimensionGroup: {range: dimension}}, {deleteDuplicates: {range}},
    {deleteEmbeddedObject: {objectId: 1}}, {deleteFilterView: {filterId: 1}}, {deleteNamedRange: {namedRangeId: "range-1"}},
    {deleteProtectedRange: {protectedRangeId: 1}}, {deleteRange: {range, shiftDimension: "ROWS"}}, {deleteSheet: {sheetId: 43}}, {deleteTable: {tableId: "table-1"}},
    {duplicateFilterView: {filterId: 1}}, {duplicateSheet: {sourceSheetId: 42, newSheetId: 44}},
    {findReplace: {find: "old", replacement: "", allSheets: true}}, {insertComment: {coordinate, content: "Comment"}},
    {insertDimension: {range: dimension}}, {insertRange: {range, shiftDimension: "COLUMNS"}}, {mergeCells: {range, mergeType: "MERGE_ALL"}},
    {moveDimension: {source: dimension, destinationIndex: 5}}, {pasteData: {coordinate, data: "a,b", type: "PASTE_NORMAL", delimiter: ","}},
    {randomizeRange: {range}}, {repeatCell: {range, cell: {userEnteredValue: {boolValue: false}}, fields: "userEnteredValue"}},
    {setBasicFilter: {filter: {range}}}, {setDataValidation: {range}}, {sortRange: {range, sortSpecs: [{dimensionIndex: 0, sortOrder: "ASCENDING"}]}},
    {textToColumns: {source: {...range, endColumnIndex: 1}, delimiterType: "COMMA"}}, {trimWhitespace: {range}}, {unmergeCells: {range}},
    {updateBanding: {bandedRange: {bandedRangeId: 1, rowProperties: {headerColor: {blue: 1}}}, fields: "rowProperties.headerColor"}},
    {updateBorders: {range, top: {style: "SOLID", colorStyle: {rgbColor: {red: 0, green: 0, blue: 0}}}}},
    {updateCells: {range, fields: "userEnteredValue"}}, {updateChartSpec: {chartId: 1, spec: {title: "Chart", basicChart: {chartType: "COLUMN"}}}},
    {updateCommentPost: {commentId: "comment-1", postId: "post-1", content: "New content"}},
    {updateConditionalFormatRule: {index: 0, newIndex: 1, sheetId: 42}},
    {updateDeveloperMetadata: {dataFilters: [{developerMetadataLookup: {metadataKey: "native"}}], developerMetadata: {metadataValue: "new value"}, fields: "metadataValue"}},
    {updateDimensionGroup: {dimensionGroup: {range: dimension, depth: 1, collapsed: true}, fields: "collapsed"}},
    {updateDimensionProperties: {range: dimension, properties: {pixelSize: 24}, fields: "pixelSize"}},
    {updateEmbeddedObjectBorder: {objectId: 1, border: {colorStyle: {rgbColor: {red: 1}}}, fields: "colorStyle"}},
    {updateEmbeddedObjectPosition: {objectId: 1, newPosition: {overlayPosition: {anchorCell: coordinate}}, fields: "anchorCell"}},
    {updateFilterView: {filter: {filterViewId: 1, title: "New title"}, fields: "title"}},
    {updateNamedRange: {namedRange: {namedRangeId: "range-1", name: "Renamed"}, fields: "name"}},
    {updateProtectedRange: {protectedRange: {protectedRangeId: 1, warningOnly: true}, fields: "warningOnly"}},
    {updateSheetProperties: {properties: {sheetId: 42, title: "Renamed tab"}, fields: "title"}},
    {updateSlicerSpec: {slicerId: 1, spec: {title: "Slicer"}, fields: "title"}},
    {updateSpreadsheetProperties: {properties: {title: "Workbook"}, fields: "title"}},
    {updateTable: {table: {tableId: "table-1", name: "RenamedTable"}, fields: "name"}},
  ];
  expect(requests).toHaveLength(69);
  for (const request of requests) {
    const input = {spreadsheet_id: "native-file", body: {requests: [request]}};
    expect(batch.inputSchema.safeParse(input).success, JSON.stringify(request)).toBe(true);
    expect(batch.inputSchema.parse(input)).toEqual(input);
  }
});

it("rejects output-only create fields and nested external data-source configuration", () => {
  for (const body of [
    {spreadsheetId: "chosen"}, {spreadsheetUrl: "https://example.test"}, {developerMetadata: []}, {dataSources: []}, {refreshSchedules: []}, {dataSourceSchedules: []},
    {properties: {defaultFormat: {}}}, {sheets: [{developerMetadata: []}]}, {sheets: [{properties: {sheetId: "42"}}]},
    {sheets: [{properties: {sheetType: "DATA_SOURCE"}}]}, {sheets: [{data: [{rowData: [{values: [{effectiveValue: {stringValue: "output"}}]}]}]}]},
    {sheets: [{data: [{rowData: [{values: [{dataSourceTable: {dataSourceId: "remote"}}]}]}]}]},
    {sheets: [{protectedRanges: [{protectedRangeId: 2}]}]},
  ]) expect(create.inputSchema.safeParse({body}).success, JSON.stringify(body)).toBe(false);
  expect(create.inputSchema.parse({body: {}})).toEqual({body: {}});
});

it("rejects unknown variants, multi-variant requests and invalid nested native unions", () => {
  const invalid = [
    {}, {deleteSheet: {sheetId: 42}, addSheet: {}}, {deleteSheet: {sheetId: "42"}}, {deleteSheet: {sheetId: -1}},
    {repeatCell: {range, cell: {userEnteredValue: {stringValue: "s", numberValue: 1}}, fields: "userEnteredValue"}},
    {updateCells: {range, start: coordinate, fields: "*"}}, {updateCells: {range, fields: ""}},
    {updateCells: {range, fields: "userEnteredFormat", rows: [{values: [{userEnteredFormat: {backgroundColorStyle: {rgbColor: {red: 2}}}}]}]}},
    {findReplace: {find: "x", replacement: "y", sheetId: 42, allSheets: true}},
    {deleteSheet: {sheetId: 42, futureField: true}},
    {updateSheetProperties: {properties: {title: "Missing target ID"}, fields: "title"}},
    {updateProtectedRange: {protectedRange: {warningOnly: true}, fields: "warningOnly"}},
    {updateCells: {range, fields: "日".repeat(2731)}},
    ...["addDataSource", "updateDataSource", "deleteDataSource", "refreshDataSource", "cancelDataSourceRefresh", "futureVariant"].map(key => ({[key]: {}})),
  ];
  for (const request of invalid) expect(batch.inputSchema.safeParse({spreadsheet_id: "native-file", body: {requests: [request]}}).success, JSON.stringify(request)).toBe(false);
});

it("bounds native create grid data and preserves UTF-8 field-mask boundaries", () => {
  const data = {rowData: [{values: [{userEnteredValue: {stringValue: "unchanged"}}]}]};
  for (const invalid of [[], Array(101).fill(data)]) expect(create.inputSchema.safeParse({body: {sheets: [{data: invalid}]}}).success).toBe(false);
  const input = {spreadsheet_id: "native-file", body: {requests: [{updateCells: {range, fields: "日".repeat(2730)}}]}};
  expect(batch.inputSchema.parse(input)).toEqual(input);
});

it("enforces native chart, pivot, chip, sorting and rotation unions", () => {
  for (const request of [
    {sortRange: {range, sortSpecs: [{dimensionIndex: 0, dataSourceColumnReference: {name: "Column"}}]}},
    {setBasicFilter: {filter: {range, filterSpecs: [{columnIndex: 0, dataSourceColumnReference: {name: "Column"}}]}}},
    {repeatCell: {range, fields: "pivotTable", cell: {pivotTable: {values: [{sourceColumnOffset: 0, formula: "=SUM(A:A)"}]}}}},
    {repeatCell: {range, fields: "pivotTable", cell: {pivotTable: {rows: [{sourceColumnOffset: 0, dataSourceColumnReference: {name: "Column"}}]}}}},
    {repeatCell: {range, fields: "pivotTable", cell: {pivotTable: {filterSpecs: [{columnOffsetIndex: 0, dataSourceColumnReference: {name: "Column"}}]}}}},
    {repeatCell: {range, fields: "chipRuns", cell: {chipRuns: [{chip: {personProperties: {email: "owner@example.test"}, richLinkProperties: {uri: "https://example.test"}}}]}}},
    {repeatCell: {range, fields: "userEnteredFormat", cell: {userEnteredFormat: {textRotation: {angle: 10, vertical: true}}}}},
    {repeatCell: {range, fields: "userEnteredFormat", cell: {userEnteredFormat: {textRotation: {angle: -91}}}}},
    {updateChartSpec: {chartId: 1, spec: {title: "No chart type"}}},
  ]) expect(batch.inputSchema.safeParse({spreadsheet_id: "native-file", body: {requests: [request]}}).success, JSON.stringify(request)).toBe(false);
  const input = {spreadsheet_id: "native-file", body: {requests: [{repeatCell: {range, fields: "userEnteredFormat", cell: {userEnteredFormat: {textRotation: {angle: -90}}}}}]}};
  expect(batch.inputSchema.parse(input)).toEqual(input);
});

it("preserves signed native overlay offsets for creation and position updates", () => {
  const overlayPosition = {anchorCell: coordinate, offsetXPixels: -10, offsetYPixels: -20, widthPixels: 400, heightPixels: 300};
  const body = {sheets: [{charts: [{spec: {basicChart: {chartType: "COLUMN"}}, position: {overlayPosition}}]}]};
  expect(create.inputSchema.parse({body})).toEqual({body});
  const input = {spreadsheet_id: "native-file", body: {requests: [{updateEmbeddedObjectPosition: {objectId: 7, newPosition: {overlayPosition}, fields: "offsetXPixels,offsetYPixels"}}]}};
  expect(batch.inputSchema.parse(input)).toEqual(input);
});

it("regenerates the complete pinned native contract offline without changing the artifact", () => {
  const path = "apps/api/src/modules/ingestion/sources/google-drive/sheets-write.generated.ts";
  const before = readFileSync(path, "utf8");
  execFileSync(process.execPath, ["scripts/generate-sheets-write-schema.mjs"]);
  expect(readFileSync(path, "utf8")).toBe(before);
});
