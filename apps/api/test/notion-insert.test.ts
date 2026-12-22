import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { notionOperations } from "../src/modules/ingestion/sources/notion/operations.js";
import { permissionFamilies } from "../src/modules/ingestion/source-operation.js";

const ID = "AB000000-0000-4000-8000-000000000001";
const divider = {type: "divider", divider: {}};
const paragraph = (children?: object[]) => ({type: "paragraph", paragraph: {rich_text: [], ...(children ? {children} : {})}});
const valid = (children: object[]) => notionOperations["pages.create"].inputSchema.safeParse({body: {parent: {page_id: ID}, children}}).success;

it("bounds the whole request at1000 blocks and two nested child levels", () => {
  const thousand = Array.from({length: 10}, () => paragraph(Array(99).fill(divider)));
  expect(valid(thousand)).toBe(true);
  expect(valid([...thousand, divider])).toBe(false);
  expect(valid([paragraph([paragraph([divider])])])).toBe(true);
  expect(valid([paragraph([paragraph([paragraph([divider])])])])).toBe(false);
});
it("keeps strict create fields closed when combined with raw body validation", () => {
  expect(notionOperations["pages.create"].inputSchema.safeParse({body: {parent: {page_id: ID}, template: {}}}).success).toBe(false);
});

const create = (body: object) => notionOperations["pages.create"].inputSchema.safeParse({body: {parent: {data_source_id: ID}, ...body}});
const text = [{text: {content: "native", link: null}, annotations: {bold: true, color: "red"}}];
it("offers one explicit Insert-content owner reauthorization profile without inventing OAuth scopes or capabilities", () => {
  expect(permissionFamilies(notionOperations).filter(family => family.family === "insert-content")).toMatchObject([{family: "insert-content", flow: "oauth", instructions: expect.stringContaining("maintainer"), profiles: [{id: "insert-content", requested_scopes: [], requirements: {any_of: [{all: [{kind: "provider_capability", value: "Insert content"}]}]}}]}]);
});
it("keeps the owner component fixture identical to Source permission instructions", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../web/test/fixtures/notion-insert-permissions.json", import.meta.url), "utf8"));
  expect(fixture).toEqual({enabled: true, families: permissionFamilies(notionOperations).filter(family => family.family === "insert-content")});
});
it.each([
  {title: text}, {rich_text: text}, {number: null}, {url: null}, {select: {name: " untouched "}},
  {multi_select: [{id: "short-property-id"}]}, {people: [{id: ID, object: "user"}]}, {email: null}, {phone_number: null},
  {date: {start: "2026-11-05", end: null, time_zone: null}}, {checkbox: false}, {relation: [{id: ID}]},
  {files: [{type: "external", name: "link", external: {url: "https://never-fetch.example/"}}, {type: "file", name: "existing", file: {url: "https://notion.example/existing"}}]},
  {status: {name: "Ready"}}, {place: {lat: 0, lon: 0}}, {verification: {state: "verified", date: {start: "2026-11-05"}}},
])("preserves writable native property shape %j", value => {
  const input = {body: {parent: {data_source_id: ID}, properties: {formula: value}}};
  expect(notionOperations["pages.create"].inputSchema.parse(input)).toEqual(input);
});

const media = {type: "external", external: {url: "https://never-fetch.example/file"}};
it.each([
  ["paragraph", {rich_text: text}], ["heading_1", {rich_text: []}], ["heading_2", {rich_text: []}], ["heading_3", {rich_text: []}], ["heading_4", {rich_text: []}],
  ["bulleted_list_item", {rich_text: []}], ["numbered_list_item", {rich_text: []}], ["to_do", {rich_text: [], checked: false}],
  ["toggle", {rich_text: []}], ["quote", {rich_text: []}], ["callout", {rich_text: [], icon: {type: "emoji", emoji: "🌿"}}],
  ["code", {rich_text: text, language: "typescript"}], ["equation", {expression: "x^2"}], ["divider", {}], ["breadcrumb", {}], ["table_of_contents", {}],
  ["table", {table_width: 1, children: [{type: "table_row", table_row: {cells: [text]}}]}], ["table_row", {cells: [text]}],
  ["column", {children: [divider]}], ["column_list", {children: [{type: "column", column: {children: [divider]}}, {type: "column", column: {children: [divider]}}]}],
  ["tab", {children: [paragraph()]}], ["synced_block", {synced_from: null, children: [divider]}], ["template", {rich_text: []}], ["link_to_page", {page_id: ID}],
  ["bookmark", {url: "https://never-fetch.example"}], ["embed", {url: "https://never-fetch.example"}],
  ["image", media], ["video", media], ["pdf", media], ["file", {...media, name: "file"}], ["audio", media],
])("accepts the approved%s request variant without response fields", (type, payload) => {
  const children = [{type, [type as string]: payload, object: "block"}];
  expect(valid(children)).toBe(true);
});

it.each([
  {properties: {x: {rich_text: [{text: {content: "x"}, plain_text: "read-only"}]}}},
  {properties: {x: {title: [], number: 1}}}, {properties: {x: {type: "title", rich_text: []}}},
  {properties: {x: {created_time: "2026-11-05"}}}, {properties: {x: {files: [{name: "x", type: "file_upload", file_upload: {id: ID}}]}}},
  {icon: {type: "file", file: {url: "https://notion.example/hosted"}}}, {icon: {type: "icon", icon: {name: "star", color: "invented"}}},
  {cover: {type: "file_upload", file_upload: {id: ID}}},
  {children: [{type: "link_to_page", link_to_page: {comment_id: ID}}]}, {children: [{type: "child_database", child_database: {title: "x"}}]},
  {children: [{type: "unknown", unknown: {}}]}, {children: [{type: "divider", divider: {}, id: ID}]}, {children: [{divider: {}}]},
  {children: [{type: "paragraph", paragraph: {rich_text: [{text: {content: "x".repeat(2001)}}]}}]},
  {children: [{type: "equation", equation: {expression: "x".repeat(1001)}}]},
  {children: [{type: "paragraph", paragraph: {rich_text: Array(101).fill({text: {content: "x"}})}}]},
])("rejects unsafe, readonly or out-of-bounds native input %j", body => {expect(create(body).success).toBe(false);});

it("counts the final UTF-8 native Markdown body including forced synchronous flags before reservation", () => {
  // This parent plus the native synchronous flags contribute126 literal ASCII bytes.
  expect(create({markdown: "x".repeat(499874)}).success).toBe(true);
  expect(create({markdown: "x".repeat(499875)}).success).toBe(false);
  expect(create({markdown: "я".repeat(250000)}).success).toBe(false);
});

it.each(["pages.create", "blocks.children.append"] as const)("checks raw%s Page/Block result JSON even under special native keys", operation => {
  const result = operation === "pages.create" ? {object: "page", id: ID} : {object: "list", type: "block", results: [{object: "block", id: ID}], has_more: false, next_cursor: null};
  const native = JSON.parse(JSON.stringify(result));
  const object = operation === "pages.create" ? native : native.results[0];
  Object.defineProperty(object, "__proto__", {value: {native_invalid: Number.NaN}, enumerable: true});
  expect(notionOperations[operation].resultSchema.safeParse(native).success).toBe(false);
});
