import { describe, expect, it } from "vitest";
import { CsvRecordScanner } from "../src/modules/ingestion/csv-record-scanner.js";

/**
 * **The byte ceiling keeps whole records only**. PostgreSQL's CSV quotes a value holding a newline, so "the last LF before the ceiling" can
 * sit inside a value; the scanner tracks quote parity — a doubled `""` toggles twice — and only an LF
 * outside quotes ends a record.
 */

const bytes = (text: string): Uint8Array => Buffer.from(text, "utf8");

function scan(ceiling: number, ...chunks: string[]) {
  const scanner = new CsvRecordScanner(ceiling);
  let within = true;
  for (const chunk of chunks) {
    within = scanner.push(bytes(chunk));
    if (!within) break;
  }
  return { within, kept: Buffer.concat(scanner.kept()).toString("utf8"), records: scanner.records };
}

describe("CsvRecordScanner", () => {
  it("keeps everything and counts every record when the stream fits", () => {
    expect(scan(1000, "id,v\n1,a\n", '2,"b\nc"\n')).toEqual({ within: true, kept: 'id,v\n1,a\n2,"b\nc"\n', records: 3 });
  });

  it("keeps a stream that ends exactly at the ceiling", () => {
    expect(scan(9, "id,v\n1,a\n")).toEqual({ within: true, kept: "id,v\n1,a\n", records: 2 });
  });

  it("drops a multi-line quoted value that straddles the ceiling, whole", () => {
    // The straddling record starts at byte 9; its first LF (inside the quotes) is before the ceiling.
    const stream = 'id,v\n1,a\n2,"line one\nline ""two""\nline three"\n3,z\n';
    const result = scan(20, stream);
    expect(result.within).toBe(false);
    expect(result.kept).toBe("id,v\n1,a\n");
    expect(result.records).toBe(2);
  });

  it("keeps the straddling value when it ends inside the ceiling, split across chunks", () => {
    // 46 bytes of whole records, then a record that would end at byte 67.
    const result = scan(50, 'id,v\n1,a\n2,"line one\nli', 'ne ""two""\nline three"\n', "3,zzzzzzzzzzzzzzzzzzz\n");
    expect(result.within).toBe(false);
    expect(result.kept).toBe('id,v\n1,a\n2,"line one\nline ""two""\nline three"\n');
    expect(result.records).toBe(3);
  });

  it("keeps nothing when the header itself does not fit", () => {
    expect(scan(3, "id,v\n1,a\n")).toEqual({ within: false, kept: "", records: 0 });
  });
});
