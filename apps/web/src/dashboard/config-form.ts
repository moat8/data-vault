/**
 * **A Source's generated `config_schema`, reduced to the fields a screen can draw**.
 *
 * The connect form is
 * *generated* from the same `z.object` that validates `POST /api/dashboard/connections`, so the form and
 * the validation cannot disagree. and a generator whose only test is a rendered tree is a generator
 * nobody can exercise against the awkward documents. Everything here takes a JSON document and
 * returns a value.
 *
 * ## The vocabulary is closed, and the refusal is the interesting half
 *
 * Four kinds — `string`, `number`, `boolean`, `enum` — and **no per-Source custom
 * screens**, which is the rule that keeps *adding a Source* a plugin edit. A property outside the
 * five is not improvised: the screen says one honest sentence and offers no button
 * (`copy.sourceConnect.unrenderable`). Rejected: rendering an unknown property as a JSON textarea,
 * which is a form that only its author can fill in and which submits something the server then
 * refuses.
 *
 *  It does not, today: the catalog serves raw
 * generated JSON Schema and this reduction happens in the browser, so the failure lands on the
 * screen instead of on startup. That divergence is deliberate and worth naming — the boot check
 * belongs to whoever moves the reduction server-side, and until then this is where it is caught.
 *
 * ## `ignored`, and why it is reported rather than dropped
 *
 * Drive's `selection` is an optional array of ids with `default: []`, and an empty selection means
 * the whole corpus. It is genuinely not a form field — folders are picked from a
 * browse tree *after* connecting, because browsing needs a live Credential — so the reduction has to
 * leave it out. What it must not do is leave it out *silently*: a property the screen dropped is a
 * property nobody can set, and the list is how a screen (or a reviewer, or this file's test) can see
 * which ones those were.
 *
 * The general rule the `selection` case is one instance of: **a property outside the vocabulary is
 * ignorable exactly when the document declares a `default`**, because then omitting it still
 * produces a config the server accepts. With no default, omitting it is legal but setting it is
 * impossible — a form that quietly cannot express what the Source takes — and that is the same
 * *cannot be reduced* the required case is.
 */

/**
 * One field, as a screen draws it. And there is no fifth member.
 *
 * ⚠ **There was a `secret` kind and it is deleted**.
 * It rendered a password box for a `string` carrying `writeOnly: true` or `format: "password"`, and
 * its value went into the flat `config` record like every other field — into `connections.config`,
 * which is plaintext `jsonb` that `GET /connections/:id/config` serves back **verbatim**. The
 * server now refuses such a schema at boot (`SourceRegistry.#assertConfigHoldsNoSecret`), so the
 * kind was a renderer for a shape that can no longer exist: a trap left standing, and the only way
 * a credential could ever have reached that column. A Source whose person brings a credential uses
 * the connect route built for one, which seals it into `credentials` under the cipher.
 */
export type ConfigField =
  | { readonly kind: "string"; readonly name: string; readonly label: string; readonly hint: string | undefined; readonly required: boolean; readonly initial: string }
  | { readonly kind: "number"; readonly name: string; readonly label: string; readonly hint: string | undefined; readonly required: boolean; readonly initial: number }
  | { readonly kind: "boolean"; readonly name: string; readonly label: string; readonly hint: string | undefined; readonly required: boolean; readonly initial: boolean }
  | {
      readonly kind: "enum";
      readonly name: string;
      readonly label: string;
      readonly hint: string | undefined;
      readonly required: boolean;
      readonly initial: string;
      readonly options: readonly string[];
    };

/**
 * The whole reduction. `unrenderable` names the **first** property it could not draw — first rather
 * than all of them, because the screen says one sentence and offers no button either way, and a list
 * would invite somebody to render the rest.
 */
export type ConfigForm =
  | { readonly kind: "renderable"; readonly fields: readonly ConfigField[]; readonly ignored: readonly string[] }
  | { readonly kind: "unrenderable"; readonly property: string };

interface JsonObject {
  readonly [key: string]: unknown;
}

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * `apiKey` → `Api key`, `directory` → `Directory`.
 *
 * **Generated from a served value, not authored English**, which is why it is here and not in
 * `copy.ts` — the same line `format/intl.ts` sits on. A property name a person should never see is
 * a plugin's problem to fix with a `title` in its schema, and `title` always wins over this.
 */
function humanize(name: string): string {
  const spaced = name
    .replace(/[_-]+/g, " ")
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return spaced.length === 0 ? name : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * A property carrying one of JSON Schema's two *do not show this back* keywords — **and it is now a
 * refusal rather than a field kind**.
 *
 * The server refuses such a `configSchema` at boot, so this document cannot arrive from a Source
 * this build registered. It is still checked here rather than assumed away, because this reduction
 * runs in a browser against whatever a server sent: the honest answer to *a config property that
 * says do not show this back* is that the screen cannot draw the form, not that it draws it in a
 * text box.
 *
 * Never guessed from the property's **name**: a heuristic on `key` or `secret` refuses somebody's
 * *keyboard shortcut* setting, and misses a plugin that called its field `pat`.
 */
function declaresASecret(property: JsonObject): boolean {
  return property["writeOnly"] === true || property["format"] === "password";
}

function enumOptions(property: JsonObject): readonly string[] | undefined {
  const declared = property["enum"];
  if (!Array.isArray(declared) || declared.length === 0) return undefined;
  return declared.every((option) => typeof option === "string") ? (declared as readonly string[]) : undefined;
}

/**
 * One property, or `null` when it is outside the vocabulary. The caller decides what `null` means —
 * which is the whole of the required/ignorable distinction and does not belong in here.
 */
function fieldOf(name: string, property: JsonObject, required: boolean): ConfigField | null {
  const label = asString(property["title"]) ?? humanize(name);
  const hint = asString(property["description"]);
  const shared = { name, label, hint, required } as const;
  const declaredDefault = property["default"];
  const type = property["type"];

  const options = enumOptions(property);
  if (options !== undefined) {
    const initial = typeof declaredDefault === "string" && options.includes(declaredDefault) ? declaredDefault : options[0];
    // `enumOptions` guarantees a non-empty list, so the fallback is a real option and never
    // `undefined` — a select whose value is not one of its own options is a control that submits
    // nothing.
    return initial === undefined ? null : { ...shared, kind: "enum", initial, options };
  }

  if (type === "string") {
    // Outside the vocabulary rather than a password box — see `declaresASecret`. The caller turns
    // that into the same *one honest sentence and no button* an unknown type gets.
    if (declaresASecret(property)) return null;
    const initial = typeof declaredDefault === "string" ? declaredDefault : "";
    return { ...shared, kind: "string", initial };
  }

  if (type === "number" || type === "integer") {
    return { ...shared, kind: "number", initial: typeof declaredDefault === "number" ? declaredDefault : 0 };
  }

  if (type === "boolean") {
    return { ...shared, kind: "boolean", initial: declaredDefault === true };
  }

  return null;
}

export function configFormOf(document: unknown): ConfigForm {
  const schema = asObject(document);
  // Not an object schema at all — an array, a `$ref`, a bare `true`. There is no property to name,
  // so the sentence is the same one and the name is the document itself.
  if (schema === null || schema["type"] !== "object") return { kind: "unrenderable", property: "" };

  const properties = asObject(schema["properties"]) ?? {};
  const requiredNames = new Set(
    (Array.isArray(schema["required"]) ? schema["required"] : []).filter(
      (name): name is string => typeof name === "string",
    ),
  );

  const fields: ConfigField[] = [];
  const ignored: string[] = [];

  // `Object.entries` preserves the document's own order, which is the plugin author's order, which
  // is the order a person reads the form in. Sorting it would be this file inventing an opinion
  // about somebody else's screen.
  for (const [name, raw] of Object.entries(properties)) {
    const property = asObject(raw);
    if (property === null) return { kind: "unrenderable", property: name };

    const field = fieldOf(name, property, requiredNames.has(name));
    if (field !== null) {
      fields.push(field);
      continue;
    }

    // Outside the vocabulary. Ignorable only if the server will fill it in — see the header.
    if (!requiredNames.has(name) && "default" in property) {
      ignored.push(name);
      continue;
    }
    return { kind: "unrenderable", property: name };
  }

  return { kind: "renderable", fields, ignored };
}
