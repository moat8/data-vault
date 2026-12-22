import path from "node:path";
import { describe, expect, it } from "vitest";
import { capSegment, safeRelativePath } from "@moat8/client-core";

describe("safeRelativePath", () => {
  it("keeps an ordinary manifest path, normalized to this platform's separator", () => {
    expect(safeRelativePath("gmail/2026/07/hello.md")).toBe(path.join("gmail", "2026", "07", "hello.md"));
  });

  it("accepts backslash-separated paths from a Windows-flavoured server", () => {
    expect(safeRelativePath("notion\\page.md")).toBe(path.join("notion", "page.md"));
  });

  it("refuses traversal out of the Local Vault", () => {
    expect(safeRelativePath("../../.ssh/authorized_keys")).toBeNull();
    expect(safeRelativePath("a/../../b")).toBeNull();
  });

  it("refuses an absolute Windows path", () => {
    expect(safeRelativePath("C:/Windows/System32/evil.dll")).toBeNull();
  });

  it("refuses a path that is nothing but separators", () => {
    expect(safeRelativePath("///")).toBeNull();
    expect(safeRelativePath("")).toBeNull();
  });

  it("redirects a remote path that would land in our own state directory", () => {
    // Otherwise the server could overwrite state.json or the ownership claim.
    expect(safeRelativePath(".moat8/state.json")).toBe(path.join("_moat8-source", "state.json"));
  });

  it("strips NUL bytes rather than passing them to the filesystem", () => {
    expect(safeRelativePath(`notes/a${String.fromCharCode(0)}.md`)).toBe(path.join("notes", "a.md"));
  });

  it("drops redundant current-directory segments", () => {
    expect(safeRelativePath("./a/./b.md")).toBe(path.join("a", "b.md"));
  });
});

describe("capSegment", () => {
  it("leaves ordinary names untouched", () => {
    expect(capSegment("hello.md")).toBe("hello.md");
  });

  it("caps a very long name at 120 bytes, keeping the extension and a stable suffix", () => {
    const long = `${"a".repeat(300)}.md`;
    const capped = capSegment(long);

    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(120);
    expect(capped.endsWith(".md")).toBe(true);
    expect(capSegment(long)).toBe(capped);
  });

  it("counts bytes, not characters, so multi-byte names are also safe", () => {
    const capped = capSegment(`${"字".repeat(100)}.md`);

    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(120);
  });

  it("gives two different long names two different capped names", () => {
    const first = capSegment(`${"a".repeat(300)}one.md`);
    const second = capSegment(`${"a".repeat(300)}two.md`);

    expect(first).not.toBe(second);
  });
});
