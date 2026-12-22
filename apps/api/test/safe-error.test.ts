import { HttpException } from "@nestjs/common";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { safeErrorForLog } from "../src/platform/http/safe-error.js";
import { normalizeEmail } from "../src/modules/identity/email-sign-in.service.js";
import { RedactingConsoleLogger } from "../src/platform/http/log-redaction.js";
import { logsDuring } from "./support/captured-logs.js";

const codeFile = fileURLToPath(new URL("../src/platform/http/safe-error.ts", import.meta.url));
const withStack = (stack: string) => Object.assign(new Error("private body"), { stack });

describe("safe server error diagnostics", () => {
  it("retains nested SQLSTATE without query values, provider data or arbitrary names", async () => {
    const database = Object.assign(new Error("SELECT customer@example.test, password-secret"), { code: "42703" });
    const query = Object.assign(new Error("query params: private-document-title"), { cause: database, name: "private-provider-name" });
    const error = new HttpException("safe client response", 503, { cause: query });
    const logger = new RedactingConsoleLogger({ json: true, colors: false });
    const { logs } = await logsDuring(async () => { logger.error(safeErrorForLog(error)); });
    expect(JSON.parse(logs).message).toMatchObject({
      kind: "http", sqlstate: "42703", causes: [{ kind: "error", sqlstate: "42703" }, { kind: "database", sqlstate: "42703" }],
    });
    for (const secret of ["SELECT", "customer@example.test", "password-secret", "private-document-title", "private-provider-name", "safe client response"]) {
      expect(logs).not.toContain(secret);
    }
  });

  it("admits finite network codes, not arbitrary five-character codes or error names", () => {
    expect(safeErrorForLog({ code: "ECONNRESET", address: "private-host", port: 123 })).toEqual({ kind: "network", system_code: "ECONNRESET" });
    expect(safeErrorForLog({ code: "ALICE", name: "SECRET", message: "SECRET" })).toEqual({ kind: "unknown" });
    expect(safeErrorForLog({ sqlstate: "53300" })).toEqual({ kind: "database", sqlstate: "53300" });
    expect(safeErrorForLog({ code: "ALICE", cause: { code: "42703" } }).sqlstate).toBe("42703");
    expect(safeErrorForLog(new TypeError("private data"))).toMatchObject({ kind: "type_error" });
    expect(safeErrorForLog("private body")).toEqual({ kind: "unknown" });
  });

  it("keeps allowed network diagnostics through the credential redactor", async () => {
    const logger = new RedactingConsoleLogger({ json: true, colors: false });
    const { logs } = await logsDuring(async () => { logger.error(safeErrorForLog({ code: "ECONNRESET", address: "private-host" })); });
    expect(JSON.parse(logs).message).toEqual({ kind: "network", system_code: "ECONNRESET" });
    expect(logs).not.toContain("private-host");
  });

  it("bounds displayed causes to four while safely looking up SQLSTATE within eight nodes", () => {
    let error: Error = Object.assign(new Error("private database"), { code: "23505" });
    for (let index = 0; index < 6; index++) error = new Error("private wrapper", { cause: error });
    const projected = safeErrorForLog(error);
    expect(projected.sqlstate).toBe("23505");
    expect(projected.causes).toHaveLength(4);
    Object.defineProperty(error, "cause", { value: error });
    expect(safeErrorForLog(error).causes).toBeUndefined();
  });

  it("does not call getters, toJSON or stringification and tolerates revoked proxies", () => {
    const fail = () => { throw new Error("private getter"); };
    const malicious = Object.defineProperties({}, {
      code: { get: fail }, cause: { get: fail }, stack: { get: fail }, toJSON: { value: fail }, toString: { value: fail },
    });
    expect(safeErrorForLog(malicious)).toEqual({ kind: "unknown" });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(safeErrorForLog(proxy)).toEqual({ kind: "unknown" });
    const getter = vi.fn(fail);
    const error = Object.defineProperty(new Error("private"), "name", { get: getter });
    expect(safeErrorForLog(error)).toEqual({ kind: "error" });
    expect(getter).not.toHaveBeenCalled();
  });

  it("supports an actual native Error stack created inside application code", () => {
    let error: unknown;
    try { normalizeEmail(null as unknown as string); } catch (caught) { error = caught; }
    const projected = safeErrorForLog(error);
    expect(projected.kind).toBe("type_error");
    expect(JSON.stringify(projected)).not.toContain("Cannot read");
    expect(projected.frames).toContainEqual(expect.objectContaining({ file: "modules/identity/email-sign-in.service.ts" }));
  });

  it("omits native stacks with oversized error text while retaining diagnostic codes", () => {
    const error = Object.assign(new Error("private".repeat(4096)), { code: "ECONNRESET" });
    const descriptor = Object.getOwnPropertyDescriptor(error, "stack");
    error.stack = `private\n    at ${codeFile}:1:1`;
    const projected = safeErrorForLog(error);
    expect(projected).toMatchObject({ kind: "network", system_code: "ECONNRESET" });
    if (descriptor?.get) expect(projected.frames).toBeUndefined();
    else expect(projected.frames).toHaveLength(1);
  });

  it("keeps only canonical existing code locations, without function names or stack messages", () => {
    const error = withStack(`private message\n    at privateFunction (${codeFile}:12:3)\n    at privateFunction (${codeFile}.secret.ts:5:1)\n    at /tmp/private-file.ts:2:1\n    at ${codeFile}?private-query:4:1`);
    expect(safeErrorForLog(error)).toEqual({ kind: "error", frames: [{ file: "platform/http/safe-error.ts", line: 12, column: 3 }] });
  });

  it("refuses symlink escapes from the shipped code root", () => {
    const directory = mkdtempSync(fileURLToPath(new URL("../src/.safe-error-", import.meta.url)));
    const outside = mkdtempSync(join(tmpdir(), "safe-error-"));
    try {
      writeFileSync(join(outside, "private.ts"), "private data");
      symlinkSync(outside, join(directory, "escape"));
      const error = withStack(`private message\n    at ${join(directory, "escape", "private.ts")}:1:1`);
      expect(safeErrorForLog(error).frames).toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("bounds frame count, text and candidate lines across the entire event", () => {
    const frame = `    at ${codeFile}:1:1`;
    expect(safeErrorForLog(withStack(`private\n${Array(20).fill(frame).join("\n")}`)).frames).toHaveLength(5);
    expect(safeErrorForLog(withStack(`private\n${"x".repeat(16 * 1024)}\n${frame}`)).frames).toBeUndefined();
    const error = new Error("private", { cause: withStack(`private\n${frame}`) });
    error.stack = `private\n${Array(32).fill("    at unknown").join("\n")}`;
    expect(safeErrorForLog(error).frames).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(safeErrorForLog(withStack(`private\n${Array(100).fill(frame).join("\n")}`))))).toBeLessThan(8 * 1024);
  });
});
