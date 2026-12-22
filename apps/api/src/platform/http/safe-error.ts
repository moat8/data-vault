import { HttpException } from "@nestjs/common";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sqlStateOf } from "../db/sqlstate.js";

type ErrorKind = "http" | "database" | "network" | "type_error" | "range_error" | "syntax_error" | "error" | "unknown";
interface SafeCause { kind: ErrorKind; sqlstate?: string; system_code?: string }
export interface SafeErrorLog extends SafeCause {
  causes?: SafeCause[];
  frames?: { file: string; line: number; column: number }[];
}

const SQLSTATES = new Set([
  "08001", "08003", "08006", "08007", "08P01", "22001", "22P02", "23502", "23503", "23505", "23514", "25P02",
  "40001", "40P01", "42501", "42601", "42703", "42P01", "53300", "53400", "57014", "57P01", "57P02", "57P03",
]);
const NETWORK_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
]);
const codeRoot = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const nativeStackGetter = Object.getOwnPropertyDescriptor(new Error(), "stack")?.get;

function plainErrorText(value: object, key: string): boolean {
  let candidate: object | null = value;
  for (let depth = 0; candidate !== null && depth < 8; depth++) {
    const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
    if (descriptor) return "value" in descriptor && typeof descriptor.value === "string"
      && descriptor.value.length <= (key === "name" ? 128 : 16 * 1024);
    candidate = Object.getPrototypeOf(candidate) as object | null;
  }
  return false;
}

function field(value: unknown, key: string): unknown {
  try {
    if (typeof value !== "object" || value === null) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && "value" in descriptor) return descriptor.value;
    // Node 24 stores even assigned stacks behind its intrinsic getter; arbitrary accessors stay unread.
    if (key === "stack" && descriptor?.get && descriptor.get === nativeStackGetter
      && plainErrorText(value, "name") && plainErrorText(value, "message")) return descriptor.get.call(value);
    return undefined;
  } catch { return undefined; }
}

function knownCode(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  return typeof value === "string" && allowed.has(value) ? value : undefined;
}

function kindOf(error: unknown): ErrorKind {
  try {
    if (error instanceof HttpException) return "http";
    if (knownCode(field(error, "code"), SQLSTATES) || knownCode(field(error, "sqlstate"), SQLSTATES)) return "database";
    if (knownCode(field(error, "code"), NETWORK_CODES)) return "network";
    if (error instanceof TypeError) return "type_error";
    if (error instanceof RangeError) return "range_error";
    if (error instanceof SyntaxError) return "syntax_error";
    return error instanceof Error ? "error" : "unknown";
  } catch { return "unknown"; }
}

function codeFile(location: string): string | undefined {
  try {
    if (/[?#%\x00-\x1f\x7f]/.test(location) || location.split(/[\\/]/).includes("..")) return undefined;
    const path = location.startsWith("file:") ? fileURLToPath(location) : location;
    const lexical = relative(codeRoot, path);
    if (isAbsolute(lexical) || lexical === ".." || lexical.startsWith(`..${sep}`)) return undefined;
    const actual = realpathSync(path);
    const file = relative(codeRoot, actual).split(sep).join("/");
    if (file.length > 512 || !/^[A-Za-z0-9_./-]+\.(?:js|ts)$/.test(file)
      || file.startsWith("../") || !statSync(actual).isFile()) return undefined;
    return file;
  } catch { return undefined; }
}

/** Preserve diagnostic codes and code locations; arbitrary error text is customer data. */
export function safeErrorForLog(error: unknown): SafeErrorLog {
  try {
    const nodes: unknown[] = [];
    const seen = new Set<unknown>();
    for (let node = error; node !== undefined && node !== null && nodes.length < 8 && !seen.has(node); node = field(node, "cause")) {
      seen.add(node);
      nodes.push(node);
    }
    // The existing SQLSTATE walker sees only fresh data properties, never getters or provider objects.
    const snapshots = nodes.map((node) => ({
      code: knownCode(field(node, "code"), SQLSTATES) ?? knownCode(field(node, "sqlstate"), SQLSTATES), cause: undefined as unknown,
    }));
    snapshots.forEach((snapshot, index) => { snapshot.cause = snapshots[index + 1]; });
    const project = (node: unknown, index: number): SafeCause => {
      const result: SafeCause = { kind: kindOf(node) };
      const sqlstate = knownCode(sqlStateOf(snapshots[index]), SQLSTATES);
      const code = knownCode(field(node, "code"), NETWORK_CODES);
      if (sqlstate !== undefined) result.sqlstate = sqlstate;
      if (code !== undefined) result.system_code = code;
      return result;
    };
    const result: SafeErrorLog = project(error, 0);
    const causes = nodes.slice(1, 5).map((node, index) => project(node, index + 1));
    if (causes.length) result.causes = causes;
    const frames: NonNullable<SafeErrorLog["frames"]> = [];
    let bytesLeft = 16 * 1024;
    let linesLeft = 32;
    for (const node of nodes.slice(0, 5)) {
      const stack = field(node, "stack");
      if (typeof stack !== "string" || !bytesLeft || !linesLeft || frames.length === 5) continue;
      const text = Buffer.from(stack.slice(0, bytesLeft)).subarray(0, bytesLeft);
      bytesLeft -= text.length;
      for (const line of text.toString("utf8").split("\n").slice(1)) {
        if (linesLeft <= 0 || frames.length === 5) break;
        linesLeft -= 1;
        const match = /^\s+at (?:[^()]*\()?((?:file:\/\/|\/)[^()\r\n]+):(\d{1,7}):(\d{1,7})\)?$/.exec(line);
        if (!match) continue;
        const file = codeFile(match[1]!);
        const row = Number(match[2]);
        const column = Number(match[3]);
        if (file && row > 0 && column > 0) frames.push({ file, line: row, column });
      }
    }
    if (frames.length) result.frames = frames;
    return result;
  } catch { return { kind: "unknown" }; }
}
