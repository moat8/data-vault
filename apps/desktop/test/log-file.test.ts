import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openLogFile } from "../src/main/log-file.js";

/**
 * The file adapter: appends, rotation, and the promise that a broken disk never takes the app
 * with it. The directory is a parameter, so this runs against a temp dir with no Electron.
 */

let dir: string;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-log-test-"));
});

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

const read = (name: string): string => fs.readFileSync(path.join(dir, name), "utf8");

describe("openLogFile", () => {
  it("creates the directory and appends one line at a time", () => {
    const nested = path.join(dir, "deep", "logs");
    const file = openLogFile({ directory: nested });
    file.write("first");
    file.write("second");
    file.close();

    expect(fs.readFileSync(path.join(nested, "main.log"), "utf8")).toBe("first\nsecond\n");
  });

  it("appends to an existing file rather than truncating a previous run's log", () => {
    const first = openLogFile({ directory: dir });
    first.write("run one");
    first.close();

    const second = openLogFile({ directory: dir });
    second.write("run two");
    second.close();

    // Losing the previous session on every launch would defeat the point: the interesting crash
    // is usually the one *before* the restart the user just did.
    expect(read("main.log")).toBe("run one\nrun two\n");
  });

  it("rotates once the active file passes maxBytes, newest first", () => {
    const file = openLogFile({ directory: dir, maxBytes: 12, keep: 2 });
    file.write("aaaa"); // 5 bytes
    file.write("bbbb"); // 10 bytes
    file.write("cccc"); // 15 → over, rotates after this line
    file.write("dddd");
    file.close();

    expect(read("main.1.log")).toBe("aaaa\nbbbb\ncccc\n");
    expect(read("main.log")).toBe("dddd\n");
  });

  it("keeps only `keep` archives, so the log is bounded on disk", () => {
    const file = openLogFile({ directory: dir, maxBytes: 4, keep: 2 });
    for (const line of ["one", "two", "three", "four", "five"]) file.write(line);
    file.close();

    expect(fs.readdirSync(dir).sort()).toEqual(["main.1.log", "main.2.log", "main.log"]);
  });

  it("goes quiet instead of throwing when the file can no longer be written", () => {
    const file = openLogFile({ directory: dir });
    file.write("before");
    // Simulate the disk going away underneath us: close the descriptor the sink still holds.
    file.close();
    fs.rmSync(path.join(dir, "main.log"));
    fs.rmSync(dir, { recursive: true, force: true });

    // A logging failure must never become an app failure — this is the whole reason `write`
    // swallows. If this throws, a full disk crashes the user's sync.
    expect(() => file.write("after")).not.toThrow();
  });

  it("reports the active path, so the boot line can name the file to send us", () => {
    const file = openLogFile({ directory: dir });
    expect(file.path).toBe(path.join(dir, "main.log"));
    file.close();
  });
});
