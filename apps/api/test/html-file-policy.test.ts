import { describe, expect, it } from "vitest";
import { excludesHtmlFile, isSavedHtmlPath } from "../src/platform/file-content/html-file-policy.js";

describe("ordinary HTML file policy", () => {
  it.each([
    ["page.html", "application/pdf", true], ["data.html", "application/json", true],
    ["page.HTM", undefined, true], ["page.xhtml", "invalid", true],
    ["report.pdf", " Text/HTML; charset=\"UTF-8\" ", true],
    ["document", "application/xhtml+xml; charset=utf-8", true],
    ["html", undefined, false], ["document.txt", "text/x-html", false],
    ["document.txt", "application/vnd.foo+html", false], ["document.txt", "invalid", false],
    ["document.txt", "text/html; broken", false], ["data.json", "application/json", false],
    ["component.vue", "text/plain", false], ["page.html\n", undefined, false],
  ])("%s with %s excludes=%s", (name, mime, expected) => {
    expect(excludesHtmlFile({ name, mime })).toBe(expected);
  });
  it.each([
    ["drive/page.html", true], ["drive/page.HTML", true], ["drive/dir.html/keep.pdf", false],
    ["drive/page.html.md", false], ["drive/page.htm", false], ["drive/page.xhtml", false],
    ["drive/data.json", false], ["drive/dir.html/", false], ["drive/page.html\n", false],
  ])("saved %s excludes=%s", (path, expected) => expect(isSavedHtmlPath(path)).toBe(expected));
});
