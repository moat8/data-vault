import { z } from "zod";
import { validOperationJson } from "../../../../platform/http/source-operation-body.js";
import { notionId as id } from "./operation-schemas.js";

// Pinned2026-03-11 request shapes: patch-page, update-a-block and page-property-values.
const text = z.string().max(2000);
const string = z.string().min(1).max(100);
const url = z.url().max(2000);
const array = <T extends z.ZodType>(item: T) => z.array(item).max(100);
const colors = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;
const color = z.enum([...colors, ...colors.map(value => `${value}_background` as const)]);
const reference = z.strictObject({id});
const user = z.strictObject({id, object: z.literal("user").optional()});
const customEmoji = z.strictObject({id, name: text.optional(), url: url.optional()});
const dateString = z.union([z.iso.date(), z.iso.datetime({offset: true, local: true})]);
const date = z.strictObject({start: dateString, end: dateString.nullable().optional(), time_zone: text.nullable().optional()});
const annotations = z.strictObject({bold: z.boolean().optional(), italic: z.boolean().optional(), strikethrough: z.boolean().optional(), underline: z.boolean().optional(), code: z.boolean().optional(), color: color.optional()});
const typed = (fields: Record<string, z.ZodType>) => z.union(Object.entries(fields).map(([key, value]) => z.strictObject({type: z.literal(key).optional(), [key]: value})));
const mention = typed({user, page: reference, database: reference, date, custom_emoji: customEmoji,
  template_mention: typed({template_mention_date: z.enum(["today", "now"]), template_mention_user: z.literal("me")}),
});
const richText = array(z.union([
  z.strictObject({type: z.literal("text").optional(), text: z.strictObject({content: text, link: z.strictObject({url}).nullable().optional()}), annotations: annotations.optional()}),
  z.strictObject({type: z.literal("mention").optional(), mention, annotations: annotations.optional()}),
  z.strictObject({type: z.literal("equation").optional(), equation: z.strictObject({expression: z.string().max(1000)}), annotations: annotations.optional()}),
]));
const external = z.strictObject({url});
export const icon = z.union([
  z.strictObject({type: z.literal("emoji"), emoji: z.string().min(1).max(100)}),
  z.strictObject({type: z.literal("external"), external}),
  z.strictObject({type: z.literal("custom_emoji"), custom_emoji: customEmoji}),
  z.strictObject({type: z.literal("icon"), icon: z.strictObject({name: string, color: z.enum(["gray", "lightgray", "brown", "yellow", "orange", "green", "blue", "purple", "pink", "red"]).optional()})}),
]);
export const cover = z.strictObject({type: z.literal("external"), external});
const optionFields = {id: string.optional(), name: text.min(1).optional(), color: z.enum(colors).optional(), description: text.min(1).nullable().optional()};
const option = z.union([z.strictObject({...optionFields, id: string}), z.strictObject({...optionFields, name: text.min(1)})]);
const file = z.union([
  z.strictObject({type: z.literal("external").optional(), name: string, external}),
  z.strictObject({type: z.literal("file").optional(), name: string, file: z.strictObject({url, expiry_time: z.iso.datetime({offset: true}).optional()})}),
]);
const writableValue = typed({
  title: richText, rich_text: richText, number: z.number().nullable(), url: url.nullable(),
  select: option.nullable(), multi_select: array(option), people: array(z.union([user, z.strictObject({id, object: z.literal("group").optional(), name: text.nullable().optional()})])),
  email: string.nullable(), phone_number: string.nullable(), date: date.nullable(), checkbox: z.boolean(),
  relation: array(reference), files: array(file), status: option.nullable(),
  place: z.strictObject({lat: z.number(), lon: z.number(), name: text.nullable().optional(), address: text.nullable().optional(), aws_place_id: text.nullable().optional(), google_place_id: text.nullable().optional()}).nullable(),
  verification: z.union([z.strictObject({state: z.literal("verified"), date: date.optional()}), z.strictObject({state: z.literal("unverified")})]),
});
const propertyName = z.string().min(1).max(4096);
const propertyNames = z.array(propertyName);
const propertyValues = z.array(writableValue);
// Zod records skip __proto__; validate every raw key/value without replacing native input.
export const writableProperties = z.intersection(z.unknown().refine(value => value !== null && typeof value === "object" && !Array.isArray(value) && propertyNames.safeParse(Object.keys(value)).success && propertyValues.safeParse(Object.values(value)).success), z.record(propertyName, writableValue));
export function boundedWrite<T extends z.ZodType>(schema: T) {
  // Intersections can hide one-sided strict-key errors; check the complete schema and bytes on raw data.
  return z.intersection(z.unknown().refine(body => validOperationJson(body) && schema.safeParse(body).success && new TextEncoder().encode(JSON.stringify(body)).length <= 500_000, "Strict native body must fit500000 UTF-8 bytes"), schema).describe("Native JSON body, at most500000 serialized UTF-8 bytes; no chunking");
}
const pageFields = {properties: writableProperties.optional(), icon: icon.nullable().optional(), cover: cover.nullable().optional()};
export const updatePageBody = boundedWrite(z.union([
  z.strictObject({...pageFields, properties: writableProperties}),
  z.strictObject({...pageFields, icon: icon.nullable()}),
  z.strictObject({...pageFields, cover: cover.nullable()}),
]));
export const committedEvidence = z.strictObject({object: z.literal("moat8_notion_committed_evidence"), committed_resource_id: id});

const language = z.enum(["abap", "abc", "agda", "arduino", "ascii art", "assembly", "bash", "basic", "bnf", "c", "c#", "c++", "clojure", "coffeescript", "coq", "css", "dart", "dhall", "diff", "docker", "ebnf", "elixir", "elm", "erlang", "f#", "flow", "fortran", "gherkin", "glsl", "go", "graphql", "groovy", "haskell", "hcl", "html", "idris", "java", "javascript", "json", "julia", "kotlin", "latex", "less", "lisp", "livescript", "llvm ir", "lua", "makefile", "markdown", "markup", "matlab", "mathematica", "mermaid", "nix", "notion formula", "objective-c", "ocaml", "pascal", "perl", "php", "plain text", "powershell", "prolog", "protobuf", "purescript", "python", "r", "racket", "reason", "ruby", "rust", "sass", "scala", "scheme", "scss", "shell", "smalltalk", "solidity", "sql", "swift", "toml", "typescript", "vb.net", "verilog", "vhdl", "visual basic", "webassembly", "xml", "yaml", "java/c/c++/c#"]);
// Update fields are independent: omitted rich_text must not require replacement or clearing.
const textAndColor = z.strictObject({rich_text: richText.optional(), color: color.optional()});
const heading = textAndColor.extend({is_toggleable: z.boolean().optional()});
const media = z.strictObject({external: external.optional(), caption: richText.optional()});
const blockPayloads = {
  embed: z.strictObject({url: url.optional(), caption: richText.optional()}),
  bookmark: z.strictObject({url: url.optional(), caption: richText.optional()}),
  image: media, video: media, pdf: media, audio: media, file: media.extend({name: string.optional()}),
  code: z.strictObject({rich_text: richText.optional(), language: language.optional(), caption: richText.optional()}),
  equation: z.strictObject({expression: z.string().max(1000)}),
  divider: z.strictObject({}), breadcrumb: z.strictObject({}), tab: z.strictObject({}),
  table_of_contents: z.strictObject({color: color.optional()}),
  link_to_page: typed({page_id: id, database_id: id}),
  table_row: z.strictObject({cells: array(richText)}),
  heading_1: heading, heading_2: heading, heading_3: heading, heading_4: heading,
  paragraph: z.strictObject({rich_text: richText.optional(), color: color.optional(), icon: icon.optional()}),
  bulleted_list_item: textAndColor, numbered_list_item: textAndColor, quote: textAndColor,
  to_do: z.strictObject({rich_text: richText.optional(), checked: z.boolean().optional(), color: color.optional()}),
  toggle: textAndColor, template: z.strictObject({rich_text: richText}),
  callout: z.strictObject({rich_text: richText.optional(), icon: icon.optional(), color: color.optional()}),
  synced_block: z.strictObject({synced_from: z.strictObject({block_id: id, type: z.literal("block_id").optional()}).nullable()}),
  table: z.strictObject({has_column_header: z.boolean().optional(), has_row_header: z.boolean().optional()}),
  column: z.strictObject({width_ratio: z.number().gt(0).lt(1).optional()}),
};
export const updateBlockBody = boundedWrite(z.union(Object.entries(blockPayloads).map(([type, payload]) => z.strictObject({type: z.literal(type), [type]: payload}))));
