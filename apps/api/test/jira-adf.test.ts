import { describe, expect, it } from "vitest";
import { adfToMarkdown } from "../src/modules/ingestion/sources/jira/adf.js";

/**
 * **ADF → Markdown**. The documents are the shapes Atlassian's public ADF
 * documentation shows for each node; the function is pure and never throws.
 */

const text = (value: string, marks?: readonly object[]) => ({ type: "text", text: value, ...(marks === undefined ? {} : { marks }) });
const paragraph = (...content: object[]) => ({ type: "paragraph", content });
const doc = (...content: object[]) => ({ version: 1, type: "doc", content });

describe("blocks", () => {
  it("renders paragraphs, headings, rules and hard breaks", () => {
    expect(
      adfToMarkdown(
        doc(
          { type: "heading", attrs: { level: 2 }, content: [text("Plan")] },
          paragraph(text("one"), { type: "hardBreak" }, text("two")),
          { type: "rule" },
          paragraph(text("end")),
        ),
      ),
    ).toBe("## Plan\n\none\ntwo\n\n---\n\nend");
  });

  it("renders bullet and ordered lists, nested by two spaces", () => {
    const item = (...content: object[]) => ({ type: "listItem", content });
    expect(
      adfToMarkdown(
        doc(
          { type: "bulletList", content: [item(paragraph(text("a")), { type: "bulletList", content: [item(paragraph(text("a1")))] }), item(paragraph(text("b")))] },
          { type: "orderedList", attrs: { order: 3 }, content: [item(paragraph(text("x"))), item(paragraph(text("y")))] },
        ),
      ),
    ).toBe("- a\n  - a1\n- b\n\n3. x\n4. y");
  });

  it("renders a code block with its language, a quote and a panel", () => {
    expect(
      adfToMarkdown(
        doc(
          { type: "codeBlock", attrs: { language: "ts" }, content: [text("const a = 1;")] },
          { type: "blockquote", content: [paragraph(text("said"))] },
          { type: "panel", attrs: { panelType: "info" }, content: [paragraph(text("note"))] },
        ),
      ),
    ).toBe("```ts\nconst a = 1;\n```\n\n> said\n\n> note");
  });

  it("renders a table as pipe rows with a separator after the first", () => {
    const cell = (type: string, value: string) => ({ type, content: [paragraph(text(value))] });
    expect(
      adfToMarkdown(
        doc({
          type: "table",
          content: [
            { type: "tableRow", content: [cell("tableHeader", "Name"), cell("tableHeader", "Hours")] },
            { type: "tableRow", content: [cell("tableCell", "a|b"), cell("tableCell", "2")] },
          ],
        }),
      ),
    ).toBe("| Name | Hours |\n| --- | --- |\n| a\\|b | 2 |");
  });
});

describe("inline", () => {
  it("applies strong, em, strike, code and link marks", () => {
    expect(
      adfToMarkdown(
        doc(
          paragraph(
            text("bold", [{ type: "strong" }]),
            text(" "),
            text("it", [{ type: "em" }]),
            text(" "),
            text("x", [{ type: "code" }]),
            text(" "),
            text("site", [{ type: "link", attrs: { href: "https://example.com" } }]),
            text(" "),
            text("gone", [{ type: "strike" }, { type: "textColor", attrs: { color: "#f00" } }]),
          ),
        ),
      ),
    ).toBe("**bold** *it* `x` [site](https://example.com) ~~gone~~");
  });

  it("renders mentions, emoji, cards and media as their text, url or name", () => {
    expect(
      adfToMarkdown(
        doc(
          paragraph(
            { type: "mention", attrs: { id: "acc-1", text: "@Ada Invented" } },
            text(" "),
            { type: "emoji", attrs: { shortName: ":smile:", text: "😄" } },
            text(" "),
            { type: "inlineCard", attrs: { url: "https://acme.atlassian.net/browse/WEB-2" } },
          ),
          { type: "mediaSingle", content: [{ type: "media", attrs: { type: "file", id: "1", alt: "screenshot.png" } }, { type: "media", attrs: { type: "file", id: "2" } }] },
        ),
      ),
    ).toBe("@Ada Invented 😄 https://acme.atlassian.net/browse/WEB-2\n\nscreenshot.png\n[media]");
  });

  it("renders a date node as a day, and nothing for one outside years 0–9999", () => {
    expect(adfToMarkdown(doc(paragraph({ type: "date", attrs: { timestamp: "1760313600000" } })))).toBe("2025-10-13");
    expect(adfToMarkdown(doc(paragraph({ type: "date", attrs: { timestamp: "9e15" } })))).toBe("");
  });
});

describe("what it never does", () => {
  it("renders an unknown node's text and never throws", () => {
    expect(adfToMarkdown(doc({ type: "futureNode", content: [paragraph(text("still readable"))] }))).toBe("still readable");
    expect(adfToMarkdown({ type: "doc", content: [{ type: "paragraph", content: "not a list" }, 7, null, [] ] })).toBe("");
    expect(adfToMarkdown({ type: "text", text: 5 })).toBe("");
  });

  it("passes a string through and turns null and undefined into nothing", () => {
    expect(adfToMarkdown("plain text")).toBe("plain text");
    expect(adfToMarkdown(null)).toBe("");
    expect(adfToMarkdown(undefined)).toBe("");
    expect(adfToMarkdown(42)).toBe("");
  });

  it("stops at a depth no honest document has", () => {
    let node: object = paragraph(text("deep"));
    for (let i = 0; i < 200; i += 1) node = { type: "blockquote", content: [node] };
    expect(() => adfToMarkdown(node)).not.toThrow();
  });

  it("leaves no trailing space and at most one blank line", () => {
    const out = adfToMarkdown(doc(paragraph(text("a  ")), paragraph(text("")), paragraph(text("b"))));
    expect(out).not.toMatch(/ \n|\n{3,}| $/);
  });
});
