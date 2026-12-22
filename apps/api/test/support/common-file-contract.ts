import type { ConvertedArtifact } from "../../src/platform/converter/index.js";

/** Identical provider bytes and literal expected content, exercised by the existing Source seams. */
export const commonFileContract: readonly {
  name: string;
  mime?: string;
  responseMime?: string;
  bytes: Uint8Array;
  text?: string;
  converted?: readonly ConvertedArtifact[];
}[] = [
  { name: "report.pdf", mime: " Application/PDF ", bytes: Buffer.from("%PDF-1.4\ncontract"), text: "# Contract\n",
    converted: [{ key: "", title: "", ext: "md", text: "# Contract\n" }] },
  { name: "download.bin", mime: "application/pdf", responseMime: "application/octet-stream", bytes: Buffer.from("%PDF-1.4\ncontract"), text: "# Contract\n",
    converted: [{ key: "", title: "", ext: "md", text: "# Contract\n" }] },
  { name: "book.xls", mime: "application/x-msexcel", bytes: Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), text: "value\r\n42\r\n",
    converted: [{ key: "7", title: "Data", ext: "csv", text: "value\r\n42\r\n" }] },
  { name: "rows.csv", mime: " Application/CSV ; charset=utf-8 ", responseMime: "text/csv; charset=utf-8", bytes: Buffer.from("a,b\r\n1,2\r\n"), text: "a,b\r\n1,2\r\n" },
  { name: "download.txt", mime: "text/plain", responseMime: "application/force-download", bytes: Buffer.from("Привет\r\n"), text: "Привет\r\n" },
  { name: "download.md", mime: "text/markdown", responseMime: "application/force-download", bytes: Buffer.from("# Привет\r\n"), text: "# Привет\r\n" },
  { name: "download.csv", mime: "text/csv", responseMime: "application/force-download", bytes: Buffer.from("a,b\r\n1,2\r\n"), text: "a,b\r\n1,2\r\n" },
  { name: "code.ts", mime: "application/octet-stream", bytes: Buffer.from("const answer = 42;\n"), text: "const answer = 42;\n" },
  { name: "Makefile", bytes: Buffer.from("all: build\n"), text: "all: build\n" },
  { name: "misleading.pdf", mime: "text/plain", bytes: Buffer.from("MIME selects text\n"), text: "MIME selects text\n" },
  { name: "response.pdf", mime: "application/octet-stream", responseMime: "text/plain", bytes: Buffer.from("response selects text\n"), text: "response selects text\n" },
  { name: "config.yaml", mime: "application/yaml; charset=windows-1251", bytes: Buffer.from([0xcf, 0x0a]), text: "П\n" },
  { name: "bom.txt", mime: "application/octet-stream", bytes: Buffer.from([0xff, 0xfe, 65, 0, 13, 0, 10, 0]), text: "\ufeffA\r\n" },
  { name: "malformed.yaml", mime: "application/yaml", bytes: Buffer.from([0xff]) },
  { name: "invalid.txt", mime: "text/plain;broken", bytes: Buffer.from("refused") },
  { name: "unsupported.csv", mime: "image/png", bytes: Buffer.from("refused") },
];
