import "reflect-metadata";
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { permissionFamilies } from "../src/modules/ingestion/source-operation.js";
import { productionSourceOperationContracts } from "../src/main.openapi.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { googleDriveSource } from "../src/modules/ingestion/sources/google-drive/google-drive.js";

it("publishes documents.get once from the production Google Drive declaration", () => {
  const registry = new SourceRegistry();
  registry.register(googleDriveSource);
  const docs = productionSourceOperationContracts().filter(({source_type, operation_id}) => source_type === "google_drive" && operation_id === "documents.get");
  expect(docs.map(({source_type, operation_id}) => [source_type, operation_id])).toEqual([["google_drive", "documents.get"]]);
});

it("keeps the owner component fixture identical to the concrete Google profile declaration", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../web/test/fixtures/google-docs-operation-permissions.json", import.meta.url), "utf8"));
  expect(fixture).toEqual({enabled: true, families: permissionFamilies(googleDriveSource.operations!).filter(family => family.family === "documents")});
});

it("accepts every approved pinned content variant with its native nested values intact", () => {
  const location = {index: 1, tabId: "t.0"};
  const range = {startIndex: 1, endIndex: 2, tabId: "t.0"};
  const tableCellLocation = {tableStartLocation: location, rowIndex: 0, columnIndex: 0};
  const tableRange = {tableCellLocation, rowSpan: 1, columnSpan: 2};
  const requests = [
    {addDocumentTab: {tabProperties: {parentTabId: "t.0", title: "日本語", index: 0, iconEmoji: "☀️"}}},
    {createDropdownDefinition: {dropdownDefinition: {dropdownDefinitionId: "kix.list", dropdownDefinitionProperties: {title: "Status", options: [{displayValue: "Open"}, {displayValue: "Done"}]}}}},
    {createFooter: {type: "DEFAULT", sectionBreakLocation: location}}, {createFootnote: {location}},
    {createHeader: {type: "DEFAULT"}}, {createNamedRange: {name: "native range", range}},
    {createParagraphBullets: {range, bulletPreset: "BULLET_DISC_CIRCLE_SQUARE"}},
    {deleteContentRange: {range}}, {deleteDropdownDefinition: {dropdownDefinitionId: "kix.list", tabId: "t.0"}},
    {deleteFooter: {footerId: "f.0"}}, {deleteHeader: {headerId: "h.0"}}, {deleteNamedRange: {name: "native range", tabsCriteria: {tabIds: ["t.0"]}}},
    {deleteParagraphBullets: {range}}, {deletePositionedObject: {objectId: "obj.0", tabId: "t.0"}}, {deleteTab: {tabId: "t.1"}},
    {deleteTableColumn: {tableCellLocation}}, {deleteTableRow: {tableCellLocation}},
    {insertDate: {dateElementProperties: {timestamp: "2026-11-05T00:00:00Z", timeZoneId: "Europe/Moscow", dateFormat: "DATE_FORMAT_ISO8601"}, location}},
    {insertDropdown: {dropdownDefinitionId: "kix.list", selectedOptionId: "dropdownItem.open", location}},
    {insertInlineImage: {uri: "https://example.test/image.png", objectSize: {width: {magnitude: 100, unit: "PT"}}, location}},
    {insertPageBreak: {location}}, {insertPerson: {personProperties: {email: "person@example.test"}, location}},
    {insertRichLink: {richLinkProperties: {uri: "https://example.test/resource"}, location}},
    {insertSectionBreak: {sectionType: "NEXT_PAGE", endOfSegmentLocation: {}}}, {insertTable: {rows: 2, columns: 3, location}},
    {insertTableColumn: {tableCellLocation, insertRight: false}}, {insertTableRow: {tableCellLocation, insertBelow: true}},
    {insertText: {text: "my_property / myProperty\n", location}}, {mergeTableCells: {tableRange}},
    {pinTableHeaderRows: {tableStartLocation: location, pinnedHeaderRowsCount: 1}},
    {replaceAllText: {replaceText: "", containsText: {text: "old", matchCase: false, searchByRegex: true}, tabsCriteria: {tabIds: ["t.0"]}}},
    {replaceImage: {imageObjectId: "img.0", uri: "https://example.test/new.png", imageReplaceMethod: "CENTER_CROP"}},
    {replaceNamedRangeContent: {namedRangeId: "range.0", text: ""}}, {unmergeTableCells: {tableRange}},
    {updateDocumentStyle: {documentStyle: {documentFormat: {documentMode: "PAGELESS"}}, fields: "documentFormat"}},
    {updateDocumentTabProperties: {tabProperties: {tabId: "t.0", title: "New tab"}, fields: "title"}},
    {updateDropdownDefinitionProperties: {dropdownDefinitionId: "kix.list", dropdownDefinitionProperties: {title: "New title"}, fields: "title", selectedOptionIdReplacements: {myProperty: "one", my_property: "two"}}},
    {updateDropdownProperties: {dropdownId: "dropdown.0", dropdownProperties: {selectedOptionId: "dropdownItem.open"}, fields: "selectedOptionId"}},
    {updateNamedStyle: {namedStyle: {namedStyleType: "HEADING_1", textStyle: {bold: true}}, fields: "named_style_type,text_style.bold"}},
    {updateParagraphStyle: {range, paragraphStyle: {alignment: "CENTER", lineSpacing: 125}, fields: "alignment,lineSpacing"}},
    {updateSectionStyle: {range, sectionStyle: {columnSeparatorStyle: "BETWEEN_EACH_COLUMN"}, fields: "columnSeparatorStyle"}},
    {updateTableCellStyle: {tableRange, tableCellStyle: {paddingTop: {magnitude: 5, unit: "PT"}}, fields: "paddingTop"}},
    {updateTableColumnProperties: {tableStartLocation: location, columnIndices: [0], tableColumnProperties: {widthType: "FIXED_WIDTH", width: {magnitude: 50, unit: "PT"}}, fields: "widthType,width"}},
    {updateTableRowStyle: {tableStartLocation: location, rowIndices: [0], tableRowStyle: {tableHeader: true, preventOverflow: true}, fields: "tableHeader,preventOverflow"}},
    {updateTextStyle: {range, textStyle: {bold: true, link: {heading: {id: "h.1", tabId: "t.0"}}}, fields: "bold,link"}},
  ];
  const input = {document_id: "Doc_native", body: {requests, writeControl: {targetRevisionId: " opaque+/= "}}};
  expect(googleDriveSource.operations!["documents.batchUpdate"]!.inputSchema.parse(input)).toEqual(input);
  expect(requests).toHaveLength(45);
});

it("rejects invalid native write unions and nested fields without stripping or coercion", () => {
  const batch = googleDriveSource.operations!["documents.batchUpdate"]!;
  const accepts = (request: unknown) => batch.inputSchema.safeParse({document_id: "Doc_native", body: {requests: [request]}}).success;
  for (const request of [
    {}, {insertText: {text: "x", location: {index: 1}}, deleteTab: {tabId: "t.0"}},
    {insertText: {text: "x", location: {index: 1}, endOfSegmentLocation: {}}},
    {insertText: {text: "x", location: {index: "1"}}},
    {insertText: {text: "x", location: {index: 1, arbitrary: true}}},
    {updateTextStyle: {range: {startIndex: 3, endIndex: 1}, fields: "bold", textStyle: {bold: true}}},
    {updateTextStyle: {range: {startIndex: 1, endIndex: 2}, fields: "link", textStyle: {link: {url: "https://example.com", headingId: "h.0"}}}},
    {createDropdownDefinition: {dropdownDefinition: {dropdownDefinitionProperties: {options: [{displayValue: "Only one"}]}}}},
  ]) expect(accepts(request), JSON.stringify(request)).toBe(false);
  for (const key of ["insertComment", "addCommentReply", "updateCommentPost", "deleteComment", "deleteCommentReply", "acceptSuggestion", "rejectSuggestion", "deleteSuggestion", "futureVariant"]) expect(accepts({[key]: {}}), key).toBe(false);
});

it("enforces pinned native field restrictions before mutation admission", () => {
  const range = {startIndex: 1, endIndex: 2};
  const invalid = [
    {createNamedRange: {name: "", range}}, {createNamedRange: {name: "x".repeat(257), range}},
    {createDropdownDefinition: {dropdownDefinition: {dropdownDefinitionId: "not-a-kix-id"}}},
    {createDropdownDefinition: {dropdownDefinition: {dropdownDefinitionProperties: {options: [{optionId: "bad-id", displayValue: "A"}, {displayValue: "B"}]}}}},
    {createDropdownDefinition: {dropdownDefinition: {dropdownDefinitionProperties: {options: [{displayValue: "A", textStyle: {bold: true}}, {displayValue: "B"}]}}}},
    {updateTextStyle: {range, fields: "foregroundColor", textStyle: {foregroundColor: {color: {rgbColor: {red: 2}}}}}},
    {updateTextStyle: {range, fields: "foregroundColor", textStyle: {foregroundColor: {color: {rgbColor: {blue: -1}}}}}},
    {updateTextStyle: {range, fields: "weightedFontFamily", textStyle: {weightedFontFamily: {fontFamily: "Arial", weight: 150}}}},
    {updateTextStyle: {range, fields: "weightedFontFamily", textStyle: {weightedFontFamily: {fontFamily: ""}}}},
    {insertInlineImage: {uri: "https://example.test/" + "日".repeat(683), location: {index: 1}}},
    {insertDate: {dateElementProperties: {timestamp: "not-a-timestamp"}, location: {index: 1}}},
    {insertDate: {dateElementProperties: {timestamp: "2026-11-05T00:00:00Z", dateFormat: "DATE_FORMAT_CUSTOM"}, location: {index: 1}}},
    {createFootnote: {location: {index: 1, segmentId: "header.0"}}},
    {updateSectionStyle: {range, fields: "columnProperties", sectionStyle: {columnProperties: [{}, {}, {}, {}]}}},
    {updateParagraphStyle: {range, fields: "borderTop", paragraphStyle: {borderTop: {width: {magnitude: 1, unit: "PT"}}}}},
    {updateDocumentStyle: {fields: "background", documentStyle: {background: {color: {}}}}},
    {updateTableColumnProperties: {tableStartLocation: {index: 1}, fields: "width", tableColumnProperties: {width: {magnitude: 4, unit: "PT"}}}},
  ];
  for (const request of invalid) expect(googleDriveSource.operations!["documents.batchUpdate"]!.inputSchema.safeParse({document_id: "Doc_native", body: {requests: [request]}}).success, JSON.stringify(request)).toBe(false);
});

it("preserves valid native scalar boundaries and color-only dropdown styles", () => {
  const range = {startIndex: 1, endIndex: 2};
  const input = {document_id: "Doc_native", body: {requests: [
    {createNamedRange: {name: "😀".repeat(128), range}},
    {createDropdownDefinition: {dropdownDefinition: {dropdownDefinitionId: "kix.ab", dropdownDefinitionProperties: {options: [{optionId: "dropdownItem.ab", displayValue: "A", textStyle: {foregroundColor: {color: {rgbColor: {red: 0, blue: 1}}}, backgroundColor: {}}}, {displayValue: "B"}]}}}},
    {updateTextStyle: {range, fields: "weightedFontFamily", textStyle: {weightedFontFamily: {fontFamily: "Arial", weight: 100}}}},
    {updateTextStyle: {range, fields: "weightedFontFamily", textStyle: {weightedFontFamily: {fontFamily: "Arial", weight: 900}}}},
    {insertInlineImage: {uri: "https://example.test/" + "x".repeat(2027), location: {index: 1}}},
    {createFootnote: {endOfSegmentLocation: {segmentId: ""}}},
  ]}};
  expect(googleDriveSource.operations!["documents.batchUpdate"]!.inputSchema.parse(input)).toEqual(input);
});
