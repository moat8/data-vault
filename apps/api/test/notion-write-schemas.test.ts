import { expect, it } from "vitest";
import { notionOperations } from "../src/modules/ingestion/sources/notion/operations.js";
const ID = "Ab000000-0000-4000-8000-000000000001";
const page = (body: unknown) => notionOperations["pages.update"].inputSchema.safeParse({page_id: ID, body});
const block = (body: unknown) => notionOperations["blocks.update"].inputSchema.safeParse({block_id: ID, body});

it("preserves all writable values, native clearing and a column named formula", () => {
  const body = {properties: JSON.parse('{"formula":{"title":[]},"my_property":{"rich_text":[{"text":{"content":" untouched "}}]},"myProperty":{"number":null},"__proto__":{"checkbox":false},"constructor":{"url":null}}'), icon: null};
  expect(page(body).success).toBe(true);
  for (const value of [
    {title: []}, {rich_text: []}, {number: 1}, {number: null}, {url: null}, {url: "https://example.test"},
    {select: {name: "new", color: "blue"}}, {select: null}, {multi_select: []}, {people: [{id: ID}]},
    {email: null}, {phone_number: null}, {date: null}, {date: {start: "2026-11-05T12:30:00+03:00", end: null, time_zone: null}},
    {checkbox: false}, {relation: []}, {files: []}, {files: [{name: "a", external: {url: "https://example.test/a"}}]},
    {files: [{type: "file", name: "existing", file: {url: "https://example.test/existing", expiry_time: "2026-11-05T12:30:00Z"}}]},
    {status: null}, {place: null}, {place: {lat: 1, lon: 2}}, {verification: {state: "unverified"}},
    {type: "number", number: null},
  ]) expect(page({properties: {formula: value}}).success, JSON.stringify(value)).toBe(true);
});

it("rejects read values, mismatched discriminators, uploads and unsafe page administration", () => {
  for (const value of [
    {formula: {string: "read only"}}, {rollup: {}}, {unique_id: {number: 1}}, {created_time: "2026-01-01"}, {button: {}},
    {last_edited_by: {id: ID}}, {title: [], id: "read-object"}, {type: "number", rich_text: []}, {number: 1, checkbox: false},
    {title: [{text: {content: "x"}, plain_text: "x"}]}, {files: [{type: "file_upload", file_upload: {id: ID}}]},
    {title: Array(101).fill({text: {content: "x"}})}, {title: [{text: {content: "x".repeat(2001)}}]},
    {checkbox: null}, {number: "1"}, {relation: null}, {date: {start: "not-a-date"}},
  ]) expect(page({properties: {x: value}}).success, JSON.stringify(value).slice(0, 150)).toBe(false);
  for (const body of [{}, {properties: null}, {icon: {type: "file_upload", file_upload: {id: ID}}}, {icon: {type: "file", file: {url: "https://example.test"}}},
    ...["parent", "children", "template", "erase_content", "is_locked", "is_archived", "in_trash", "archived", "url", "revision"].map(key => ({icon: null, [key]: true})),
  ]) expect(page(body).success).toBe(false);
});

it("accepts only update-specific matching block variants and native replacement arrays", () => {
  const examples = {
    embed: {url: "https://example.test", caption: []}, bookmark: {}, image: {caption: []}, video: {}, pdf: {}, audio: {}, file: {name: "new"},
    code: {language: "typescript", caption: []}, equation: {expression: "x"}, divider: {}, breadcrumb: {}, tab: {}, table_of_contents: {color: "red"},
    link_to_page: {page_id: ID}, table_row: {cells: [[]]}, heading_1: {rich_text: []}, heading_2: {rich_text: []}, heading_3: {rich_text: []}, heading_4: {rich_text: []},
    paragraph: {rich_text: []}, bulleted_list_item: {rich_text: []}, numbered_list_item: {rich_text: []}, quote: {rich_text: []},
    to_do: {checked: false}, toggle: {rich_text: []}, template: {rich_text: []}, callout: {icon: {type: "emoji", emoji: "🥨"}},
    synced_block: {synced_from: null}, table: {has_column_header: false}, column: {width_ratio: 0.5},
  };
  for (const [type, payload] of Object.entries(examples)) expect(block({type, [type]: payload}).success, type).toBe(true);
  for (const body of [
    {paragraph: {rich_text: []}}, {type: "paragraph", to_do: {checked: true}}, {type: "paragraph", paragraph: {}, to_do: {}},
    {type: "paragraph", object: "block", paragraph: {}}, {type: "paragraph", paragraph: {children: []}},
    {type: "image", image: {file_upload: {id: ID}}}, {type: "link_to_page", link_to_page: {comment_id: ID}},
    {type: "column_list", column_list: {}}, {type: "child_page", child_page: {title: "new"}}, {type: "unsupported", unsupported: {}},
    {type: "paragraph", paragraph: {rich_text: [], random: true}}, {type: "paragraph", paragraph: {rich_text: null}},
    {type: "table", table: {table_width: 2}}, {type: "column", column: {width_ratio: 1}},
    {type: "paragraph", paragraph: {}, in_trash: true}, {type: "code", code: {language: "future"}},
  ]) expect(block(body).success, JSON.stringify(body)).toBe(false);
});

it("validates raw native property names and special-key values without a blanket name ban", () => {
  expect(page({properties: {["x".repeat(4096)]: {number: 1}}}).success).toBe(true);
  expect(page({properties: {["x".repeat(4097)]: {number: 1}}}).success).toBe(false);
  expect(page({properties: {"": {number: 1}}}).success).toBe(false);
  expect(page({properties: JSON.parse('{"__proto__":42}')}).success).toBe(false);
  expect(page({properties: JSON.parse('{"__proto__":{"number":null}}')}).success).toBe(true);
});

it("enforces native stringRequest/textRequest bounds and accepts group references without an object discriminator", () => {
  expect(page({properties: {people: {people: [{id: ID, name: "Engineering"}]}}}).success).toBe(true);
  for (const value of [
    {select: {id: "x".repeat(101)}}, {status: {id: "x".repeat(101)}}, {select: {name: ""}},
    {email: "x".repeat(101)}, {phone_number: "x".repeat(101)}, {phone_number: ""},
    {files: [{name: "x".repeat(101), external: {url: "https://example.test/a"}}]},
  ]) expect(page({properties: {x: value}}).success).toBe(false);
  expect(block({type: "file", file: {name: "x".repeat(101)}}).success).toBe(false);
});
