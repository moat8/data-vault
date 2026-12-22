import { describe, expect, it } from "vitest";
import type { CoreEvent } from "@moat8/client-core";
import { maskPath } from "@moat8/client-core";
import { createLogger, formatLine, logCoreEvent, redact } from "../src/main/logger.js";
import type { LogSink } from "../src/main/logger.js";

/**
 * The logging story, proved without a disk or a window.
 *
 * `Logger` is a port over a `LogSink`, so everything that decides what a line SAYS — the level,
 * the scope, the redaction, how a `CoreEvent` reads — is asserted here against an array. The
 * load-bearing behaviour is redaction: a Setup code or a Device token in a plaintext file that
 * users mail to support is a real credential leak, and it is the only reason logging whole IPC
 * requests is safe at all.
 */

function recordingSink(): LogSink & { lines: string[] } {
  const lines: string[] = [];
  return { lines, write: (line) => lines.push(line) };
}

/** A logger frozen at one instant, so a test can assert the whole line including its timestamp. */
function frozenLogger(sink: LogSink) {
  return createLogger({ sink, directory: "/tmp/logs", now: () => Date.parse("2026-07-24T12:33:01.123Z") });
}

describe("redact", () => {
  it("replaces every secret-looking value, however it is spelled", () => {
    expect(
      redact({
        setupCode: "M8-4F2K-9QX7-K4TP",
        deviceToken: "moat8_device_secret",
        Authorization: "Bearer nope",
        apiKey: "k-123",
        folder: "/Users/me/Vault",
      }),
    ).toEqual({
      setupCode: "[redacted]",
      deviceToken: "[redacted]",
      Authorization: "[redacted]",
      apiKey: "[redacted]",
      folder: "/Users/me/Vault",
    });
  });

  it("reaches secrets nested inside the request object an IPC call logs", () => {
    // This is the shape `app:enroll` actually carries, which is the whole point: the wrapper in
    // the composition root logs `{ req }` wholesale and trusts redaction to make that safe.
    expect(redact({ req: { setupCode: "M8-4F2K-9QX7-K4TP", name: "personal" } })).toEqual({
      req: { setupCode: "[redacted]", name: "personal" },
    });
  });

  it("shortens a long string rather than letting one line swallow the file", () => {
    const redacted = redact({ message: "x".repeat(600) }) as { message: string };
    expect(redacted.message).toHaveLength(512 + "…(600)".length);
    expect(redacted.message.endsWith("…(600)")).toBe(true);
  });

  it("survives a circular object instead of throwing inside a log call", () => {
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic.self = cyclic;
    expect(() => formatLine({ at: 0, level: "info", scope: null, message: "m", fields: cyclic })).not.toThrow();
  });
});

/**
 * File names are the user's private data — "Divorce papers.docx", "Offer — Acme.pdf". The log
 * exists to catch sync anomalies and must never be the thing that publishes their document
 * titles when they mail it to support. What survives is the connector and the file type.
 */
describe("maskPath", () => {
  it("keeps the service and masks the file", () => {
    expect(maskPath("gmail/Invoice from Acme.pdf")).toMatch(/^gmail\/\[[0-9a-f]{8}\]\.pdf$/);
  });

  it("collapses intermediate directories, which are as revealing as the filename", () => {
    // `notion/Personal/Therapy notes/session-3.md` must not leak "Therapy notes" either.
    const masked = maskPath("notion/Personal/Therapy notes/session-3.md");

    expect(masked).toMatch(/^notion\/\[[0-9a-f]{8}\]\.md$/);
    expect(masked).not.toContain("Therapy");
    expect(masked).not.toContain("Personal");
  });

  it("gives the same file the same token every time, so it can be counted", () => {
    // "this one file has failed 40 times" must still be answerable from the log.
    expect(maskPath("gmail/2026/07/hello.md")).toBe(maskPath("gmail/2026/07/hello.md"));
    expect(maskPath("gmail/a.md")).not.toBe(maskPath("gmail/b.md"));
  });

  it("distinguishes the same filename under different services", () => {
    expect(maskPath("gmail/a.md")).not.toBe(maskPath("notion/a.md"));
  });

  it("masks a bare filename that has no service segment at all", () => {
    expect(maskPath("secrets.md")).toMatch(/^\[[0-9a-f]{8}\]\.md$/);
  });

  it("keeps the extension, because a file type identifies nobody", () => {
    expect(maskPath("drive/report.xlsx").endsWith(".xlsx")).toBe(true);
    // A leading-dot name has no extension, and a suspiciously long one is not a type.
    expect(maskPath("gmail/.env")).toMatch(/^gmail\/\[[0-9a-f]{8}\]$/);
    expect(maskPath("gmail/a.thisisnotanextension")).toMatch(/^gmail\/\[[0-9a-f]{8}\]$/);
  });

  it("handles Windows separators and an empty path without throwing", () => {
    expect(maskPath("gmail\\2026\\note.md")).toMatch(/^gmail\/\[[0-9a-f]{8}\]\.md$/);
    expect(maskPath("")).toBe("[empty]");
  });
});

describe("formatLine", () => {
  it("writes a greppable timestamp, level, scope, message and fields", () => {
    const sink = recordingSink();
    frozenLogger(sink).scoped("ipc").info("app:sync-now ✓", { ms: 412 });

    expect(sink.lines).toEqual(["2026-07-24 12:33:01.123Z info  [ipc] app:sync-now ✓ {\"ms\":412}"]);
  });

  it("omits the JSON tail entirely when there are no fields", () => {
    const sink = recordingSink();
    frozenLogger(sink).warn("something odd");

    expect(sink.lines).toEqual(["2026-07-24 12:33:01.123Z warn  something odd"]);
  });

  it("flattens a multi-line message, so one entry is always one line", () => {
    // Real input: the renderer's console and a forwarded stack trace both arrive with newlines,
    // and an entry that spills across lines makes `grep` report the wrong thing rather than
    // nothing — the failure mode that is worse than no log at all.
    const sink = recordingSink();
    frozenLogger(sink).error("boom\n  at render (app.js:1)\n  at mount");

    expect(sink.lines).toHaveLength(1);
    expect(sink.lines[0]).toBe("2026-07-24 12:33:01.123Z error boom ⏎ at render (app.js:1) ⏎ at mount");
  });

  it("nests scopes, so a Vault's lines say which subsystem they came from", () => {
    const sink = recordingSink();
    frozenLogger(sink).scoped("update").scoped("feed").debug("polled");

    expect(sink.lines[0]).toContain("[update:feed] polled");
  });
});

describe("logCoreEvent", () => {
  const sink = recordingSink();
  const write = (event: CoreEvent): string => {
    sink.lines.length = 0;
    logCoreEvent(frozenLogger(sink), "personal", event);
    return sink.lines[0] ?? "";
  };

  it("scopes every engine line by Vault, so a two-Vault install stays readable", () => {
    expect(write({ type: "pulse:restored" })).toContain("[vault:personal]");
  });

  it("raises an engine error to error level", () => {
    expect(write({ type: "error", message: "the server is unreachable", retryable: true })).toBe(
      '2026-07-24 12:33:01.123Z error [vault:personal] the server is unreachable {"retryable":true}',
    );
  });

  it("keeps the per-file detail at debug, so `info` still reads as a story", () => {
    expect(write({ type: "file:updated", path: "notes/b.md" })).toContain("debug");
    expect(write({ type: "sync:start", listed: 9, toCheck: 2, unchanged: 7 })).toContain("info");
  });

  it("warns — never merely notes — when the safety floor held back a cleanup", () => {
    // A skipped cleanup means the client refused a destructive manifest. If that is ever the
    // reason a user's files went missing, it must be visible at `warn`, not buried in `debug`.
    expect(write({ type: "sync:cleanup-skipped", stale: 40, tracked: 42, reason: "unconfirmed" })).toContain("warn");
  });

  it("summarizes a finished sync the same way the CLI does", () => {
    const line = write({
      type: "sync:done",
      durationMs: 1234,
      result: {
        listed: 9,
        downloaded: 2,
        deleted: 1,
        skipped: 6,
        missing: [],
        tooLarge: 0,
        failed: 0,
        repairableFailed: 0,
        rejected: 0,
        manifestVersion: "m-7",
        cleanupSkipped: false,
        aborted: false,
      },
    });
    expect(line).toContain("sync done — 2 updated, 6 unchanged, 1 removed");
    expect(line).toContain('{"durationMs":1234}');
  });

  it("covers the whole event union, so a new engine event cannot land unlogged", () => {
    // The compile-time half of this guard lives in `logCoreEvent`'s `default: assertHandled(...)`,
    // which narrows to `never` — note that `tsc` does NOT typecheck this directory, so the
    // enforcement has to sit in `src/`. What this test adds is that every arm actually writes
    // something, rather than matching and falling through.
    const events: CoreEvent[] = [
      { type: "sync:start", listed: 1, toCheck: 1, unchanged: 0 },
      { type: "sync:progress", checked: 1, toCheck: 1, downloaded: 1, missing: 0, failed: 0 },
      { type: "sync:cleanup-skipped", stale: 1, tracked: 2, reason: "never-reconciled" },
      { type: "sync:skipped-locked", message: "locked" },
      { type: "sync:skipped-parked", message: "parked" },
      { type: "manifest:page", page: 1, items: 10, total: 10, hasMore: false, durationMs: 12 },
      { type: "file:updated", path: "a", bytes: 1024, durationMs: 30 },
      { type: "file:size-mismatch", path: "a", expectedBytes: 99, actualBytes: 4, source: "manifest" },
      { type: "file:removed", path: "a" },
      { type: "file:remove-failed", path: "a", message: "EACCES" },
      { type: "file:missing", path: "a" },
      { type: "file:gone", path: "a" },
      { type: "file:unretrievable", path: "a", reason: "too_large" },
      { type: "file:too-large", path: "a", sizeBytes: 209715200, limitBytes: 104857600 },
      { type: "file:failed", path: "a", message: "boom" },
      { type: "file:rejected", path: "a", reason: "unsafe" },
      { type: "http:retry", method: "GET", path: "/api/device/manifest", attempt: 1, status: 503, waitMs: 1000, message: "HTTP 503" },
      { type: "repair:requested", missing: 1, repairableFailed: 0, queued: 1, available: 0, gone: 0, unretrievable: 0, waitMs: 5000 },
      { type: "repair:failed", message: "no", waitMs: 5000 },
      { type: "pulse:sent", status: "behind", refresh: "idle", intervalSeconds: 45 },
      { type: "pulse:degraded", intervalSeconds: 60, message: "no pulse endpoint" },
      { type: "pulse:restored" },
      { type: "pulse:stopped" },
      { type: "error", message: "boom", retryable: false },
    ];
    for (const event of events) expect(write(event)).not.toBe("");
  });

  it("keeps a download's numbers on the line, with the name masked", () => {
    const line = write({ type: "file:updated", path: "gmail/Invoice from Acme.pdf", bytes: 4096, durationMs: 87 });

    expect(line).toContain('"bytes":4096');
    expect(line).toContain('"durationMs":87');
    expect(line).toContain(`"path":"${maskPath("gmail/Invoice from Acme.pdf")}"`);
    expect(line).not.toContain("Invoice");
  });

  it("scrubs the name out of the server's error text, not just the path field", () => {
    // `file:failed` carries up to 200 chars of the server's own body, and a server that says
    // "could not export gmail/Invoice from Acme.pdf" would undo the masking next to it.
    const line = write({
      type: "file:failed",
      path: "gmail/Invoice from Acme.pdf",
      message: 'GET /api/device/files/download failed with 500: {"error":"export failed for Invoice from Acme.pdf"}',
    });

    expect(line).not.toContain("Invoice");
    expect(line).toContain("export failed for gmail/[");
  });

  it("masks the path on every event that carries one — no arm left plaintext", () => {
    // The leak this guards is a single missed call site: one unmasked `file:*` arm is enough
    // to put a user's document titles in a file they will happily email to support.
    const pathEvents: CoreEvent[] = [
      { type: "file:updated", path: "gmail/Secret Plan.md", bytes: 1, durationMs: 1 },
      { type: "file:size-mismatch", path: "gmail/Secret Plan.md", expectedBytes: 9, actualBytes: 1, source: "manifest" },
      { type: "file:removed", path: "gmail/Secret Plan.md" },
      { type: "file:remove-failed", path: "gmail/Secret Plan.md", message: "EACCES" },
      { type: "file:missing", path: "gmail/Secret Plan.md" },
      { type: "file:gone", path: "gmail/Secret Plan.md" },
      { type: "file:unretrievable", path: "gmail/Secret Plan.md", reason: "refused_by_source" },
      { type: "file:too-large", path: "gmail/Secret Plan.md", sizeBytes: 209715200, limitBytes: 104857600 },
      { type: "file:failed", path: "gmail/Secret Plan.md", message: "boom" },
      { type: "file:rejected", path: "gmail/Secret Plan.md", reason: "unsafe path" },
    ];

    for (const event of pathEvents) {
      const line = write(event);
      expect(line, event.type).not.toContain("Secret Plan");
      expect(line, event.type).toContain("gmail/[");
    }
  });

  it("raises a retry to warn — a limping Vault must not read as a healthy one", () => {
    const line = write({
      type: "http:retry",
      method: "GET",
      path: "/api/device/files/download",
      attempt: 2,
      status: 503,
      waitMs: 2000,
      message: "HTTP 503",
    });

    expect(line).toContain("warn");
    expect(line).toContain("retrying GET /api/device/files/download");
    expect(line).toContain('"attempt":2');
  });

  it("raises a size mismatch to warn, with both numbers side by side", () => {
    const line = write({
      type: "file:size-mismatch",
      path: "big.md",
      expectedBytes: 4_000_000,
      actualBytes: 4,
      source: "content-length",
    });

    expect(line).toContain("warn");
    expect(line).toContain('"expectedBytes":4000000');
    expect(line).toContain('"actualBytes":4');
  });
});
