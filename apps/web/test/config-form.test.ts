import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { configFormOf, type ConfigField } from "../src/dashboard/config-form.js";

/**
 * **`config_schema` → the fields a connect screen draws**.
 *
 * A pure reduction with no React in it, so the vocabulary can be exercised against documents rather
 * than against a rendered tree. `string`, `secret`, `number`,
 * `boolean`, `enum`. and the interesting behaviour is at its edges. what happens to a property
 * outside it, and what happens to Drive's `selection`, which is a real array of ids that this screen
 * deliberately does not ask for.
 *
 * ## The documents are the registry's own, not invented here
 *
 * `fixtures/registry-config-schemas.json` holds what `z.toJSONSchema(plugin.configSchema, {io:
 * "input"})` produced for the two registered Sources when it was captured; nothing re-checks it
 * against the plugins, so a plugin change means re-capturing it. Testing a
 * reducer against a hand-written approximation of Zod's output is testing the approximation: zod v4
 * emits no `additionalProperties` for a stripping object and moves a defaulted property *out* of
 * `required`, and both facts decide a branch below.
 */

const REGISTRY: Record<string, unknown> = JSON.parse(
  readFileSync(fileURLToPath(new URL("./fixtures/registry-config-schemas.json", import.meta.url)), "utf8"),
) as Record<string, unknown>;

const DRIVE = REGISTRY["google_drive"];
const FIXTURE = REGISTRY["fixture-files"];
const TELEGRAM = REGISTRY["telegram"];

function fieldsOf(document: unknown): readonly ConfigField[] {
  const form = configFormOf(document);
  if (form.kind !== "renderable") throw new Error(`expected a renderable form, got ${form.kind}`);
  return form.fields;
}

describe("the two documents the registry actually serves", () => {
  it("asks a person for nothing at all to connect Drive", () => {
    // Drive's only property is `selection`, an optional array of ids with a default of `[]`, and an
    // empty selection means the whole corpus. So the connect screen has no form on it — which is
    // also why there is no separate consent route: there would be nothing on the first one.
    const form = configFormOf(DRIVE);

    expect(form.kind).toBe("renderable");
    expect(fieldsOf(DRIVE)).toEqual([]);
  });

  it("names what it left out rather than dropping it silently", () => {
    // `selection` is not *absent* from the reduction; it is **ignored**, and the screen can say so.
    // Folders are picked from a browse tree after connecting, because browsing needs a live
    // credential and cannot happen before consent.
    const form = configFormOf(DRIVE);

    expect(form.kind === "renderable" && form.ignored).toEqual(["selection"]);
  });

  it("asks nothing for Fathom, whose schema has no properties at all [fathom-connector spec §3.4]", () => {
    const form = configFormOf(REGISTRY["fathom"]);

    expect(form).toEqual({ kind: "renderable", fields: [], ignored: [] });
  });

  it("asks for nothing at all to connect Telegram, whose configuration is the empty object", () => {
    // A strict `{}` — `additionalProperties: false` and no property — so the paste form is the name of
    // nothing and the token, and the reducer must read it as renderable rather than as unknown.
    const form = configFormOf(TELEGRAM);

    expect(form.kind).toBe("renderable");
    expect(fieldsOf(TELEGRAM)).toEqual([]);
    expect(form.kind === "renderable" && form.ignored).toEqual([]);
  });

  it("asks for the Fixture's one required setting, as a string", () => {
    expect(fieldsOf(FIXTURE)).toEqual([
      { kind: "string", name: "directory", label: "Directory", hint: undefined, required: true, initial: "" },
    ]);
  });
});

describe("the closed vocabulary [spec §7.2]", () => {
  const document = {
    type: "object",
    properties: {
      title: { type: "string", title: "Board name", description: "The one at the top" },
      apiKey: { type: "string" },
      pageSize: { type: "integer", default: 50 },
      includeArchived: { type: "boolean", default: false },
      region: { type: "string", enum: ["eu", "us"] },
    },
    required: ["title", "apiKey", "region"],
  };

  it("reduces each shape to its own kind, in the document's own order", () => {
    expect(fieldsOf(document).map((field) => `${field.name}:${field.kind}`)).toEqual([
      "title:string",
      "apiKey:string",
      "pageSize:number",
      "includeArchived:boolean",
      "region:enum",
    ]);
  });

  it("takes the label and the hint from the document when it carries them", () => {
    const [title] = fieldsOf(document);

    expect(title).toMatchObject({ label: "Board name", hint: "The one at the top" });
  });

  it("makes a label out of the property name when it does not", () => {
    // Generated from a served value rather than authored, exactly like `format/intl.ts`'s dates —
    // which is why it is not in `copy.ts` and why `test/copy.test.ts` has nothing to say about it.
    const [, apiKey] = fieldsOf(document);

    expect(apiKey?.label).toBe("Api key");
  });

  it("carries requiredness from the document's own `required` list", () => {
    const required = Object.fromEntries(fieldsOf(document).map((field) => [field.name, field.required]));

    expect(required).toEqual({ title: true, apiKey: true, pageSize: false, includeArchived: false, region: true });
  });

  it("starts a field at the document's default, so a submitted form matches what was shown", () => {
    const initial = Object.fromEntries(fieldsOf(document).map((field) => [field.name, field.initial]));

    expect(initial).toEqual({ title: "", apiKey: "", pageSize: 50, includeArchived: false, region: "eu" });
  });

  it("keeps an enum's options, in the document's order", () => {
    const region = fieldsOf(document).find((field) => field.name === "region");

    expect(region).toMatchObject({ kind: "enum", options: ["eu", "us"] });
  });

  it("⚠ refuses a property that says *do not show this back*, in either spelling", () => {
    // There is no `secret` kind any more. `writeOnly` and
    // `format: "password"` are JSON Schema's two *do not show this back* keywords, and a field
    // generated from `config_schema` writes its value into `connections.config` — plaintext `jsonb`
    // that `GET /connections/:id/config` serves back verbatim. The server refuses such a schema at
    // boot (`SourceRegistry.#assertConfigHoldsNoSecret`); this is the same refusal at the far end,
    // so a document from a server that did not refuse it draws no form rather than a password box.
    for (const property of [{ type: "string", writeOnly: true }, { type: "string", format: "password" }]) {
      expect(configFormOf({ type: "object", properties: { pin: property }, required: ["pin"] })).toEqual({
        kind: "unrenderable",
        property: "pin",
      });
    }
  });

  it("never refuses on the property's *name* — that would be a heuristic, not a keyword", () => {
    // Guessing from a name containing "key" or "secret" refuses somebody's *keyboard shortcut*
    // setting and misses a plugin that called its field `pat`.
    const guessed = configFormOf({
      type: "object",
      properties: { secretSauce: { type: "string" }, apiKey: { type: "string" } },
    });

    expect(guessed.kind === "renderable" && guessed.fields.map((field) => field.kind)).toEqual(["string", "string"]);
  });
});

describe("what it refuses to draw [spec §7.2]", () => {
  it("refuses the whole form when a required property is outside the vocabulary", () => {
    // One honest sentence and no button beats a screen that submits something the server refuses.
    const form = configFormOf({
      type: "object",
      properties: { mapping: { type: "object" } },
      required: ["mapping"],
    });

    expect(form).toEqual({ kind: "unrenderable", property: "mapping" });
  });

  it("names the first property it could not draw, not the last", () => {
    const form = configFormOf({
      type: "object",
      properties: { first: { type: "object" }, second: { type: "object" } },
      required: ["first", "second"],
    });

    expect(form).toMatchObject({ property: "first" });
  });

  it("ignores an optional property outside the vocabulary when the server has a default for it", () => {
    // Drive's `selection` generalised: the server fills it in, so leaving it out still produces a
    // valid config. The screen loses the ability to set it, which is why it is reported rather than
    // dropped.
    const form = configFormOf({
      type: "object",
      properties: { weights: { type: "object", default: {} } },
    });

    expect(form).toEqual({ kind: "renderable", fields: [], ignored: ["weights"] });
  });

  it("refuses an optional property outside the vocabulary with no default", () => {
    // Omitting it is legal and setting it is impossible, so the person would be looking at a form
    // that quietly cannot express what the Source accepts. That is the case §7.2 calls *cannot be
    // reduced*, and the honest answer is the same one.
    const form = configFormOf({ type: "object", properties: { weights: { type: "object" } } });

    expect(form).toMatchObject({ kind: "unrenderable", property: "weights" });
  });

  it("refuses a document that is not an object schema at all", () => {
    for (const document of [undefined, null, 7, "a string", [], { type: "array" }]) {
      expect(configFormOf(document).kind, JSON.stringify(document)).toBe("unrenderable");
    }
  });

  it("draws an empty form for an object schema with no properties", () => {
    // Not the same thing as *cannot be drawn*: a Source that asks for nothing is connectable, and
    // this is the shape the whole flow is built around.
    expect(configFormOf({ type: "object" })).toEqual({ kind: "renderable", fields: [], ignored: [] });
  });
});
