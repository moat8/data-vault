import { expect, it } from "vitest";
import { textAttachmentExtension } from "../src/modules/ingestion/sources/text-attachments.js";

it.each([
  ["note.MD", "text/markdown", "md"],
  ["note.md", "text/plain; charset=utf-8", "md"],
  ["note.txt", "text/plain", "txt"],
  ["note.txt", "application/octet-stream", "txt"],
  ["note.md", undefined, "md"],
  ["note.txt", "", "txt"],
  ["note.txt", "application/pdf", undefined],
  ["note.md", "text/html", undefined],
  ["note.csv", "text/plain", undefined],
  ["note.json", "text/plain", undefined],
  ["note", "text/plain", undefined],
  ["note.txt.exe", "application/octet-stream", undefined],
])("admits only named TXT/MD with compatible MIME: %s / %s", (name, mime, expected) => {
  expect(textAttachmentExtension({ name: name!, ...(mime === undefined ? {} : { mime }) })).toBe(expected);
});
