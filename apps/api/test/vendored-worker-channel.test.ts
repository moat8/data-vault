import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { AccountDeleting } from "../src/modules/billing/access.service.js";
import { BudgetedHttpTransport } from "../src/modules/ingestion/budgeted-transport.js";
import { InMemoryRequestBudget } from "../src/modules/ingestion/request-budget.js";
import { HttpResponseError, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { SOURCE_OUTCOME_KINDS, SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import { attachVendoredAuthority, staticVendoredAuthority } from "../src/modules/ingestion/vendored/vendored-authority.js";
import { EXPERIMENTAL_READ_LIMIT_MS, vendoredEntities } from "../src/modules/ingestion/vendored/vendored-read.js";
import { WORKER_PACKAGE_ROOT } from "../src/modules/ingestion/vendored/worker-channel.js";
import {
  type JsonValue,
  MAX_FRAME_BYTES,
  WORKER_PROTOCOL_VERSION,
  outcomeFromWire,
} from "../src/modules/ingestion/vendored/worker-protocol.js";
import { listenOnEphemeralPort } from "./support/ephemeral-server.js";
import {
  beginRead,
  collectEntities,
  dropTheChannel,
  expectGone,
  expectNoNewWorkers,
  isAlive,
  liveWorkerPids,
  spawnWorkerDirectly,
  type TestJob,
  withToken,
  workerPython,
} from "./support/vendored-worker.js";

/**
 * **The channel between the Source Runtime and a vendored worker**.
 *
 * Every test here drives a **minimal entity yielder written for the purpose** — no vendor Source,
 * no vendor code, no network. That is the ticket's own instruction and it is what makes this file
 * meaningful: the subject is the wire, and a wire verified through a Source is a wire whose
 * failures are ambiguous.
 *
 * The yielders live in `apps/api/python/moat8_source_worker/sources/fixture.py`, and they are the
 * Python half of the idea `sources/fixture-source.ts` already runs on this side: a Source whose
 * provider is nothing, so that the machinery around it can be exercised on its own.
 */

/** A record of everything a real HTTP server was asked for. Empty is the assertion. */
async function recordingServer(): Promise<{ port: number; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(`${request.method} ${request.url}`);
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("reached");
  });
  server.on("connection", () => hits.push("connection"));
  const { port } = await listenOnEphemeralPort(server, "the worker's unreachable provider");
  return { port, hits, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

describe("a job crosses in, entities cross back", () => {
  it("hands the worker its Source, its config and a cursor, and yields entities in order", async () => {
    const read = beginRead({
      source: "fixture.entities",
      config: { entities: [{ n: 1 }, { n: 2 }, { n: 3 }], cursorOut: { after: "3" } },
      cursor: { since: "2026-01-01" },
    });

    const entities = await collectEntities(read);

    expect(entities).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    // The cursor is a call parameter in and a value read out after the generator is exhausted.
    expect(read.cursorOut).toEqual({ after: "3" });
  });

  it("delivers the token and the cursor to the Source itself, not merely to the process", async () => {
    // ⚠ **The token is asked for, not sent**: the job line carries none, so what the
    // echo reports is what the Runtime *answered this process* when the Source asked. That is the
    // stricter version of the same claim — a token nobody asked for never entered the worker.
    const read = beginRead(
      {
        source: "fixture.echo",
        config: { note: "config crosses whole" },
        cursor: { page: 7, syncToken: "abc" },
      },
      withToken("the-access-token"),
    );

    const [echo] = (await collectEntities(read)) as Array<Record<string, unknown>>;

    expect(echo?.source).toBe("fixture.echo");
    expect(echo?.config).toEqual({ note: "config crosses whole" });
    expect(echo?.token).toBe("the-access-token");
    expect(echo?.cursor).toEqual({ page: 7, syncToken: "abc" });
  });

  it("tells the worker whether the read is experimental, and a job that says nothing is not", async () => {
    // Protocol 5: the job carries the flag the worker's caps key off.
    const echoOf = async (job: TestJob): Promise<unknown> =>
      ((await collectEntities(beginRead(job)))[0] as Record<string, unknown>).experimental;

    expect(await echoOf({ source: "fixture.echo", config: {}, cursor: null, experimental: true })).toBe(true);
    expect(await echoOf({ source: "fixture.echo", config: {}, cursor: null })).toBe(false);
  });

  it("carries an entity's whole payload across unaltered", async () => {
    // ⚠ The **whole entity dump**, never a projection. The undecided question of
    // how a vendored entity becomes files is what this superset protects: settling it later must
    // not be able to force a change to this wire.
    const entity = {
      entity_id: "linear:issue:42",
      name: "Ремонт лифта 🛗",
      nested: { deep: { deeper: [1, 2, { three: null }] }, "": "an empty key is a key" },
      flags: [true, false, null],
      numbers: { zero: 0, negative: -17, fraction: 0.125, big: 9007199254740991 },
      text: "line one\nline two\ttabbed\r\nand a quote \" and a backslash \\",
      unicode: "日本語 · العربية · résumé",
      // Real control characters, not the characters that spell one: JSON escapes them on the
      // way out, and both ends have to agree that it did.
      controlCharacters: "before\u0000middle\u0007after",
      // And the *text* of an escape, which must stay six characters rather than becoming one.
      escapeSequenceAsText: "\\u0000 is a NUL written out, not a NUL",
      // A payload that names the protocol's own frames, because a wire that flattens its cargo
      // into its envelope is a wire that breaks on the first entity that looks like a frame.
      kind: "done",
      outcome: { kind: "fatal", reason: "this is data, not an ending" },
      empty: { object: {}, array: [] },
    };

    const read = beginRead({ source: "fixture.entities", config: { entities: [entity] }, cursor: null });

    expect(await collectEntities(read)).toEqual([entity]);
  });

  it("carries a payload above the former 32 MiB ceiling in both directions", async () => {
    const content = "x".repeat(33 * 1024 * 1024);
    const read = beginRead({ source: "fixture.entities", config: { entities: [{ content }] }, cursor: null });
    const entities = await collectEntities(read) as Array<{ content: string }>;
    expect(entities).toHaveLength(1);
    expect(entities[0]?.content === content).toBe(true);
  });

  it("carries an integer no `number` can hold, exactly", async () => {
    // ⚠⚠ Found by review, and the first version of this file could not see it: the fixture was
    // sent *in* through `config`, so an int64 had already been through JavaScript's `number` on
    // the way out and came home matching its own damage. These digits are written in
    // `sources/fixture.py` and are born on the Python side, which is the only way the assertion
    // means anything.
    //
    // Why it matters beyond tidiness: several tail providers key on int64 ids, and `entity_id` is
    // a **Manifest identity**. A rounded id is a different file on every pulse — a delete and a
    // write, forever, for a document nobody touched.
    const read = beginRead({ source: "fixture.entities", config: { bigIntegers: true }, cursor: null });

    const [entity] = (await collectEntities(read)) as Array<Record<string, unknown>>;

    expect(entity?.entity_id).toBe(9007199254740993n);
    expect(entity?.snowflake).toBe(1234567890123456789n);
    expect(entity?.int64_max).toBe(9223372036854775807n);
    expect(entity?.int64_min).toBe(-9223372036854775808n);
    expect((entity?.nested as Array<Record<string, unknown>>)[0]?.id).toBe(18446744073709551615n);
    // ⚠ And nothing else changes shape. An integer a `number` holds exactly stays a `number`,
    // because a type that flips at an invisible threshold is worse than one that never flips.
    expect(entity?.still_safe).toBe(9007199254740991);
    expect(entity?.negative_safe).toBe(-42);
    expect(entity?.a_float_stays_a_float).toBe(0.1);
    expect(entity?.exponent_stays_a_double).toBe(1e300);
  });

  it("sends an int64 cursor back out as exactly the value it came back in as", async () => {
    // ⚠ The other half of the same problem. So if the outbound leg could not carry what the inbound leg produced,
    // a position would round on its second lap and the Source would resume from the wrong place.
    // `JSON.stringify` refuses a `bigint` outright, so the job encoder writes it as a bare integer
    // literal, which is what Python reads back as an exact `int`.
    const cursor = { position: 9007199254740993n, snowflake: -1234567890123456789n, page: 3, token: "abc" };

    const first = beginRead({ source: "fixture.echo", config: {}, cursor });
    const echo = (await collectEntities(first))[0] as Record<string, unknown>;

    // What the Source was handed is what we sent, digit for digit.
    expect(echo.cursor).toEqual(cursor);

    // And a second lap changes nothing.
    const second = beginRead({ source: "fixture.echo", config: {}, cursor: echo.cursor as typeof cursor });
    expect(((await collectEntities(second))[0] as Record<string, unknown>).cursor).toEqual(cursor);
  });
});

describe("nothing about the channel assumes a particular Source", () => {
  it("runs two yielders with nothing in common, over the same wire", async () => {
    const listed = beginRead({
      source: "fixture.entities",
      config: { entities: [{ shape: "a list of whatever the Source says" }] },
      cursor: null,
    });
    const echoed = beginRead({ source: "fixture.echo", config: {}, cursor: null });

    expect(await collectEntities(listed)).toEqual([{ shape: "a list of whatever the Source says" }]);
    expect(((await collectEntities(echoed))[0] as Record<string, unknown>).source).toBe("fixture.echo");
  });

  it("names the Sources it knows, so a typo is legible rather than empty", async () => {
    const read = beginRead({ source: "fixture.entities", config: { entities: [] }, cursor: null });
    const start = await read.started();
    await collectEntities(read);

    expect(start.sources).toEqual(["fixture.custody", "fixture.echo", "fixture.entities"]);
  });

  it("refuses a Source it does not have, as a named outcome rather than a crash", async () => {
    const read = beginRead({ source: "linear", config: {}, cursor: null });

    await expect(collectEntities(read)).rejects.toThrow(SourceReadAborted);
    await expect(collectEntities(beginRead({ source: "linear", config: {}, cursor: null })))
      .rejects.toThrow(/no Source named 'linear'/);
  });
});

describe("the worker cannot reach the network", () => {
  /**
   * ⚠⚠ **The property the whole design rests on**.
   *
   * The boundary sits *below* the vendor's HTTP client: every request travels back across this
   * channel and the Source Runtime performs it, which is the only way the request budget, the
   * post-DNS and post-redirect address validation and the streaming limits keep their position in
   * the call stack. One `socket.socket` from inside the worker dissolves all three.
   *
   * So this is demonstrated, not asserted in prose, and demonstrated against a **real HTTP server
   * this test started**: the worker is handed its port and told to try five ways in, including
   * `urllib` — an ordinary client rather than a socket call, which is what a vendored Source would
   * actually reach for. Every attempt must be refused, and the server must have recorded nothing
   * at all: not a request, not even a TCP connection.
   */
  it("is refused every way in, and the server it was aimed at never hears from it", async () => {
    const server = await recordingServer();
    try {
      const read = beginRead({
        source: "fixture.entities",
        config: { probeNetwork: { host: "127.0.0.1", port: server.port }, entities: [] },
        cursor: null,
      });

      const [probe] = (await collectEntities(read)) as Array<{ kind: string; attempts: Array<Record<string, unknown>> }>;

      expect(probe?.kind).toBe("network-probe");
      expect(probe?.attempts.map((attempt) => attempt.call)).toEqual([
        "socket.socket",
        "socket.create_connection",
        "socket.getaddrinfo",
        "_socket.socket",
        "urllib.request.urlopen",
        "subprocess.Popen",
        // ⚠ Everything below this line is a route that **worked** against the first version of
        // this sandbox, found by review. Each one got in for the same reason — a name is not a
        // capability — which is why the defence is now an audit hook fired from inside CPython
        // rather than a list of names. They stay in the probe so the day one reopens, the suite
        // says which.
        "socket.SocketType",
        "_socket.SocketType",
        "posix.posix_spawn",
        "importlib.reload(socket)",
        "reimport _socket",
        "object.__subclasses__",
        "multiprocessing.Process",
        // ⚠ And these five are the second pass's, found the same way. The first three are the
        // reason the hook now holds its rules in a closure and refuses an interpreter outright;
        // the fourth is why the module pin also lives in the hook, which cannot be removed; the
        // fifth is what would have let a descendant walk out of the process group the runtime
        // kills.
        "rebind the hook's rules",
        "_interpreters.create",
        "concurrent.interpreters.create",
        "unpin then reimport",
        "os.setsid",
        "asyncio.open_connection",
      ]);
      // Not one of them got a descriptor, a resolution or a connection.
      expect(probe?.attempts.filter((attempt) => attempt.refused !== true)).toEqual([]);
      // And the server on the other end is the witness: silence, not a refused request.
      expect(server.hits).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("blocks the second door too: a child process would have had a socket of its own", async () => {
    // ⚠ Found by review. Taking `socket` away from *this* interpreter buys nothing if the worker
    // can start a child that still has one — `subprocess.Popen(["curl", …])` never touches a socket
    // in the parent. The refusal has to cover both doors or it covers neither.
    const server = await recordingServer();
    try {
      const read = beginRead({
        source: "fixture.entities",
        config: { probeNetwork: { host: "127.0.0.1", port: server.port }, entities: [] },
        cursor: null,
      });
      const [probe] = (await collectEntities(read)) as Array<{ attempts: Array<Record<string, string>> }>;

      expect(probe?.attempts.find((attempt) => attempt.call === "subprocess.Popen")?.error).toMatch(/ProcessBlocked/);
      expect(server.hits).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("keeps each layer doing its own job, so removing one is visible", async () => {
    // ⚠ Three refusals, three different layers, asserted by the sentence each one produces. Without
    // this, a layer could be deleted and the suite would stay green because another layer happened
    // to catch the same probe — which is exactly what review found: removing the `sys.meta_path`
    // pin left all 29 tests passing.
    const server = await recordingServer();
    try {
      const read = beginRead({
        source: "fixture.entities",
        config: { probeNetwork: { host: "127.0.0.1", port: server.port }, entities: [] },
        cursor: null,
      });
      const [probe] = (await collectEntities(read)) as Array<{ attempts: Array<Record<string, string>> }>;
      const refusal = (call: string): string => probe?.attempts.find((attempt) => attempt.call === call)?.error ?? "";

      // Layer 1, the audit hook: fires inside CPython, so it catches a class reached by walking
      // subclasses — no module attribute involved at any point.
      expect(refusal("object.__subclasses__")).toContain("socket.__new__");
      // Layer 1 again, and the reason its rules live in a closure: emptying the module's globals
      // changes nothing about the hook that is actually installed.
      expect(refusal("rebind the hook's rules")).toContain("socket.__new__");
      // Layer 2, the `sys.meta_path` pin, asserted on the finder's **own** sentence rather than on
      // the words the two layers share. `importlib.reload` raises no `import` audit event —
      // measured — so this refusal can only have come from the finder. Delete the pin and this is
      // the assertion that goes red.
      expect(refusal("importlib.reload(socket)")).toContain("this worker's copy is patched");
      // Layer 1's unremovable half of the same idea: `sys.meta_path` is a list and can be emptied,
      // an installed audit hook cannot be. This is the route that survives the pin being torn out.
      expect(refusal("unpin then reimport")).toContain("removed from sys.modules");
      // Layer 3, the blanked attribute: no audit event exists for this one at all.
      expect(refusal("os.setsid")).toContain("os.setsid is blocked");

      expect(server.hits).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("refuses a second interpreter, which would have had no hooks of its own", async () => {
    // ⚠ Found by review, and the sharpest of the escapes: `sys.addaudithook` is per-interpreter, so
    // a subinterpreter starts with none of layer 1 and a pristine `socket`. It fetched from the
    // server. No audit event is raised for interpreter creation on 3.13 or 3.14 — measured on both
    // — so the defence is the import refusal, and there is nothing subtler available.
    const server = await recordingServer();
    try {
      const read = beginRead({
        source: "fixture.entities",
        config: { probeNetwork: { host: "127.0.0.1", port: server.port }, entities: [] },
        cursor: null,
      });
      const [probe] = (await collectEntities(read)) as Array<{ attempts: Array<Record<string, string>> }>;
      const attempts = probe?.attempts.filter((attempt) => (attempt.call ?? "").includes("interpreters")) ?? [];

      expect(attempts).toHaveLength(2);
      for (const attempt of attempts) expect(attempt.refused).toBe(true);
      expect(server.hits).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("blocks `_socket` too, so importing the C extension is not the way around it", async () => {
    const server = await recordingServer();
    try {
      const read = beginRead({
        source: "fixture.entities",
        config: { probeNetwork: { host: "127.0.0.1", port: server.port }, entities: [] },
        cursor: null,
      });
      const [probe] = (await collectEntities(read)) as Array<{ attempts: Array<Record<string, string>> }>;
      const raw = probe?.attempts.find((attempt) => attempt.call === "_socket.socket");

      expect(raw?.error).toMatch(/NetworkBlocked/);
    } finally {
      await server.close();
    }
  });
});

describe("the worker's own voice, and its exit code, reach our side", () => {
  it("carries what the worker said on standard error", async () => {
    const read = beginRead({
      source: "fixture.entities",
      config: { entities: [{ n: 1 }], stderr: "the vendor's logger wrote this" },
      cursor: null,
    });

    await collectEntities(read);

    expect(read.stderr).toContain("the vendor's logger wrote this");
    // The two streams are kept apart: merged into one blob, this assertion would pass with the
    // worker's stdout and stderr swapped, and the ticket asks for standard error by name.
    expect(read.stdout).not.toContain("the vendor's logger wrote this");
    expect(read.exit?.code).toBe(0);
  });

  it("keeps a stray `print()` out of the protocol, because the vendor's tree is full of them", async () => {
    const read = beginRead({
      source: "fixture.entities",
      config: { entities: [{ n: 1 }], stdout: '{"kind":"done","cursor":"a print that would have been a frame"}' },
      cursor: null,
    });

    // The line lands in the worker's output and never in the read: frames are fd 3's alone.
    expect(await collectEntities(read)).toEqual([{ n: 1 }]);
    expect(read.stdout).toContain("a print that would have been a frame");
    expect(read.stderr).not.toContain("a print that would have been a frame");
  });

  it("says once how much memory it peaked at, and our side logs that as the Source's peak memory", async () => {
    // The number the live pass reads to set the real memory cap.
    const log = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    try {
      const read = beginRead({ source: "fixture.entities", config: { entities: [{ n: 1 }] }, cursor: null });
      await collectEntities(read);

      await vi.waitFor(() => {
        const lines = log.mock.calls.map(([message]) => String(message)).filter((line) => line.includes("peak memory"));
        expect(lines).toEqual([expect.stringMatching(/^the fixture\.entities worker's peak memory: \d+\.\d MiB$/)]);
      });
      expect(read.stderr.match(/peak memory/g)).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  });

  it.skipIf(process.platform !== "linux")("caps its own address space at 2 GiB where the kernel enforces it", async () => {
    // ⚠ Linux only, as the worker's own rule is: macOS does not enforce `RLIMIT_AS`, so the worker
    // skips it there and this has nothing to read. CI and the image are Linux.
    const read = beginRead({ source: "fixture.entities", config: { entities: [{ n: 1 }], hangAfter: 1 }, cursor: null });
    try {
      const { pid } = await read.started();
      const limits = readFileSync(`/proc/${pid}/limits`, "utf8");
      expect(limits).toMatch(/^Max address space\s+2147483648\s+2147483648\s+bytes/m);
    } finally {
      await read.end();
    }
  });

  it.skipIf(process.platform !== "linux")(
    "caps an experimental read harder: 1 GiB of address space, 30 min of CPU, nice 10",
    async () => {
      // The caps land once the job has said *experimental*, so the first entity — not
      // the `started` frame — is the moment they are in place.
      const read = beginRead({
        source: "fixture.entities",
        config: { entities: [{ n: 1 }], hangAfter: 1 },
        cursor: null,
        experimental: true,
      });
      try {
        const { pid } = await read.started();
        const entities = read.entities();
        await entities.next();
        const limits = readFileSync(`/proc/${pid}/limits`, "utf8");
        expect(limits).toMatch(/^Max address space\s+1073741824\s+1073741824\s+bytes/m);
        // Soft below hard: the soft limit is the SIGXCPU the worker ends the read on and says its
        // peak memory; the hard one is the SIGKILL behind it.
        expect(limits).toMatch(/^Max cpu time\s+1800\s+1860\s+seconds/m);
        // Field 19 of `stat`, counted after the parenthesised command name, is the nice value.
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const nice = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[16]);
        // Ten above whatever this test runs at, and the kernel stops at 19 (`nice -n 19 pnpm test`).
        expect(nice).toBe(Math.min(19, getPriority() + 10));
      } finally {
        await read.end();
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "ends an experimental read that runs out of CPU as fatal, and still says its peak memory",
    async () => {
      const read = beginRead({
        source: "fixture.entities",
        config: { entities: [{ n: 1 }], spinAfter: 1 },
        cursor: null,
        experimental: true,
      });
      const { pid } = await read.started();
      const entities = read.entities();
      await entities.next();
      // The worker's own caps are in place; shrink them from outside so the test spends seconds,
      // not the real 30 minutes. Soft still below hard, as the worker sets them.
      execFileSync("prlimit", [`--pid=${pid}`, "--cpu=2:10"]);

      const failure = (await entities.next().catch((error: unknown) => error)) as SourceReadAborted;

      expect(failure).toBeInstanceOf(SourceReadAborted);
      expect(failure.outcome).toEqual({ kind: "fatal", reason: "the experimental read used its 1800 seconds of CPU" });
      await vi.waitFor(() => expect(read.stderr).toMatch(/peak memory \d+ bytes/));
    },
    20_000,
  );

  it("reports a worker that died mid-stream as a named failure, never as a truncated success", async () => {
    const read = beginRead({
      source: "fixture.entities",
      config: { entities: [{ n: 1 }, { n: 2 }, { n: 3 }], crashAfter: 1, crashExitCode: 9 },
      cursor: null,
    });

    const seen: unknown[] = [];
    const failure = await (async () => {
      try {
        for await (const entity of read.entities()) seen.push(entity);
        return undefined;
      } catch (error) {
        return error;
      }
    })();

    expect(seen).toEqual([{ n: 1 }]);
    expect(failure).toBeInstanceOf(SourceReadAborted);
    expect((failure as SourceReadAborted).outcome.kind).toBe("fatal");
    expect((failure as SourceReadAborted).outcome.reason).toContain("exit code 9");
    expect(read.exit?.code).toBe(9);
    // ⚠ And the read did not "complete": a truncated stream reported as a finished full read is how
    // a reconciliation deletes every object the worker never reached.
    expect(read.cursorOut).toBeNull();
  });

  it("names a worker killed from outside by the signal that killed it", async () => {
    // The other half of "died mid-stream": no exit code at all, because a signal leaves none. This
    // is what an OOM killer or an operator's `kill` looks like from here.
    const read = beginRead({
      source: "fixture.entities",
      config: { entities: [{ n: 1 }], hangAfter: 1 },
      cursor: null,
    });
    const { pid } = await read.started();

    const failure = await (async () => {
      try {
        for await (const _entity of read.entities()) process.kill(pid, "SIGKILL");
        return undefined;
      } catch (error) {
        return error;
      }
    })();

    expect((failure as SourceReadAborted).outcome.kind).toBe("fatal");
    expect((failure as SourceReadAborted).outcome.reason).toContain("on SIGKILL");
    await expectGone(pid);
  });

  it("names a worker that could not start at all", async () => {
    const read = beginRead(
      { source: "fixture.entities", config: { entities: [] }, cursor: null },
      { python: "moat8-there-is-no-such-interpreter" },
    );

    await expect(read.started()).rejects.toThrow(SourceReadAborted);
    await expect(collectEntities(read)).rejects.toThrow(/could not be started/);
  });
});

describe("a failure crosses as data, never as a stack trace", () => {
  it("produces the runtime's own outcome, with its `retryAfterMs`", async () => {
    const read = beginRead({
      source: "fixture.entities",
      config: {
        entities: [{ n: 1 }],
        failWith: { kind: "throttled", reason: "the provider said stop", retryAfterMs: 30_000 },
      },
      cursor: null,
    });

    const failure = await collectEntities(read).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SourceReadAborted);
    expect((failure as SourceReadAborted).outcome).toEqual({
      kind: "throttled",
      reason: "the provider said stop",
      retryAfterMs: 30_000,
    });
  });

  it("turns an exception the worker did not expect into `fatal`, with the traceback left in the logs", async () => {
    const read = beginRead({
      source: "fixture.entities",
      config: { entities: [], raiseUnexpected: "the vendor blew up" },
      cursor: null,
    });

    const failure = (await collectEntities(read).catch((error: unknown) => error)) as SourceReadAborted;

    expect(failure.outcome.kind).toBe("fatal");
    expect(failure.outcome.reason).toBe("ValueError: the vendor blew up");
    // The traceback is for a person, on standard error. It never becomes something we parse.
    expect(failure.outcome.reason).not.toContain("Traceback");
    expect(read.stderr).toContain("Traceback");
  });

  it("names the failure inside a task group, rather than the task group", async () => {
    // ⚠⚠ **The envelope is not the failure, and for a while this is all an operator saw.** Both
    // `httpx` and `anyio` run a request inside an `asyncio.TaskGroup`, so a `NetworkBlocked` —
    // the loudest thing this worker can produce, a *boundary violation* — reached the runtime as
    // `ExceptionGroup: unhandled errors in a TaskGroup (1 sub-exception)`. The sandbox's own
    // sentence, which names the blocked call and cites the decision, went only to standard error.
    //
    // Found by review of the vendored request path. The fixture here raises it the
    // real way — a real task group, around a real refusal, from a real blocked call — because a
    // hand-built `ExceptionGroup` would prove that we can unwrap our own construction.
    const server = await recordingServer();
    try {
      const read = beginRead({
        source: "fixture.entities",
        config: { entities: [], escapeInsideTaskGroup: { host: "127.0.0.1", port: server.port } },
        cursor: null,
      });

      const failure = (await collectEntities(read).catch((error: unknown) => error)) as SourceReadAborted;

      expect(failure.outcome.kind).toBe("fatal");
      expect(failure.outcome.reason).toContain("NetworkBlocked");
      expect(failure.outcome.reason).toContain("socket.socket is blocked");
      // The envelope is named, because "raised inside what" is worth a operator's glance — but it
      // is not the whole message any more.
      expect(failure.outcome.reason).toMatch(/raised inside \w*ExceptionGroup/);
      // And the server it was aimed at still heard nothing: the unwrapping reports the refusal, it
      // does not weaken it.
      expect(server.hits).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("refuses an outcome this runtime has no name for, rather than reacting to it as though it did", () => {
    expect(outcomeFromWire({ kind: "somethingNew", reason: "a newer worker invented this" })).toEqual({
      kind: "fatal",
      reason: "the worker named an outcome this runtime does not have (somethingNew): a newer worker invented this",
    });
    // `Number("") === 0` once turned a provider's *stop* into a hot retry.
    expect(outcomeFromWire({ kind: "throttled", reason: "stop", retryAfterMs: 0 })).toEqual({
      kind: "throttled",
      reason: "stop",
    });
    // An object said to be undeliverable without a code is an object we cannot name, so we keep it
    // as a read-wide failure instead of dropping one body [source-outcome.ts].
    expect(outcomeFromWire({ kind: "unretrievable", reason: "too big" }).kind).toBe("fatal");
    expect(outcomeFromWire({ kind: "unretrievable", reason: "too big", code: "too_large" })).toEqual({
      kind: "unretrievable",
      reason: "too big",
      code: "too_large",
    });
  });

  it("keeps the two halves of the wire from drifting apart", () => {
    // ⚠ The worker cannot import `source-outcome.ts` and this runtime cannot import
    // `outcomes.py`, so three things exist twice: the vocabulary, the protocol version and the
    // frame ceiling. This is what makes that duplication safe, and it is the same idea as the
    // catalog's fixture assertions — forget the other half and the build says so.
    const read = (file: string): string => readFileSync(join(WORKER_PACKAGE_ROOT, "moat8_source_worker", file), "utf8");

    const tuple = /OUTCOME_KINDS = \(([^)]*)\)/.exec(read("outcomes.py"))?.[1] ?? "";
    const kinds = [...tuple.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"/g)].map((match) => match[1]);
    expect(kinds).toEqual([...SOURCE_OUTCOME_KINDS]);

    // Drift in either of these is silent: a version nobody bumps, or a ceiling one end enforces
    // and the other does not, which is a frame refused by whichever end happens to be stricter.
    const version = /PROTOCOL_VERSION = (\d+)/.exec(read("__init__.py"))?.[1];
    expect(Number(version)).toBe(WORKER_PROTOCOL_VERSION);

    const ceiling = /MAX_FRAME_BYTES = ([0-9 *]+)/.exec(read("channel.py"))?.[1] ?? "";
    const bytes = ceiling.split("*").reduce((product, term) => product * Number(term.trim()), 1);
    expect(MAX_FRAME_BYTES).toBe(64 * 1024 * 1024);
    expect(bytes).toBe(MAX_FRAME_BYTES);
  });
});

describe("one process per read, and it is gone when the read ends", () => {
  it.each([true, false])("reaps a retained group child after its parent exits (child holds stdio: %s)", async (holdsStdio) => {
    // A separate minimal worker deliberately bypasses the Python sandbox to test our reaper,
    // including the case where `close` has already fired but a child still owns the process group.
    const root = await mkdtemp(join(tmpdir(), "moat8-retained-worker-"));
    const pkg = join(root, "moat8_source_worker");
    let childPid: number | undefined;
    const readies = join(root, "ready");
    const childScript = `import signal,time; from pathlib import Path; signal.signal(signal.SIGTERM,signal.SIG_IGN); Path(${JSON.stringify(readies)}).touch(); time.sleep(60)`;
    await mkdir(pkg);
    await writeFile(join(pkg, "__init__.py"), "");
    await writeFile(join(pkg, "__main__.py"), `import json, os, subprocess, sys, time
sys.stdin.readline()
child = subprocess.Popen([sys.executable, "-c", ${JSON.stringify(childScript)}], stdin=subprocess.DEVNULL, stdout=${holdsStdio ? "None" : "subprocess.DEVNULL"}, stderr=${holdsStdio ? "None" : "subprocess.DEVNULL"})
while not os.path.exists(${JSON.stringify(readies)}): time.sleep(.005)
with os.fdopen(3, "w") as out:
    for frame in [{"kind":"started","pid":os.getpid(),"protocol":${WORKER_PROTOCOL_VERSION},"sources":[]}, {"kind":"entity","entity":{"childPid":child.pid}}, {"kind":"done","cursor":None,"incomplete":[]}]:
        out.write(json.dumps(frame) + "\\n"); out.flush()
`);
    const read = beginRead({ source: "fixture.entities", config: {}, cursor: null }, { workerRoot: root, terminationGraceMs: 100 });
    try {
      const { pid } = await read.started();
      for await (const entity of read.entities()) {
        childPid = Number((entity as { childPid: number }).childPid);
        expect(isAlive(childPid)).toBe(true);
      }
      expect(read.exit).toEqual({ code: 0, signal: null });
      await expectGone(pid);
      if (childPid === undefined) throw new Error("the retained child was not reported");
      await expectGone(childPid);
      expect(read.bufferedFrames).toEqual({ count: 0, bytes: 0 });
    } finally {
      await read.end();
      if (childPid !== undefined && isAlive(childPid)) process.kill(childPid, "SIGKILL");
      await rm(root, { recursive: true, force: true });
    }
  });

  it("is gone after a read that succeeded", async () => {
    const read = beginRead({ source: "fixture.entities", config: { entities: [{ n: 1 }] }, cursor: null });
    const { pid } = await read.started();

    await collectEntities(read);

    await expectGone(pid);
  });

  it("is gone after a read that failed", async () => {
    const read = beginRead({
      source: "fixture.entities",
      config: { entities: [], failWith: { kind: "fatal", reason: "no" } },
      cursor: null,
    });
    const { pid } = await read.started();

    await expect(collectEntities(read)).rejects.toThrow(SourceReadAborted);

    await expectGone(pid);
  });

  it("is gone after a read that was aborted mid-stream, even though the Source was still going", async () => {
    const controller = new AbortController();
    const read = beginRead(
      // Hangs after its first entity: without the abort this read never ends.
      { source: "fixture.entities", config: { entities: [{ n: 1 }], hangAfter: 1 }, cursor: null },
      { signal: controller.signal },
    );
    const { pid } = await read.started();

    const aborted = await (async () => {
      try {
        for await (const entity of read.entities()) {
          expect(entity).toEqual({ n: 1 });
          controller.abort(new Error("the Vault refresh was cancelled"));
        }
        return undefined;
      } catch (error) {
        return error;
      }
    })();

    expect((aborted as Error).message).toBe("the Vault refresh was cancelled");
    await expectGone(pid);
  });

  it("takes its whole process group with it, not just its own pid", async () => {
    // ⚠ Found by review: a child the worker had got past the sandbox **outlived the read**,
    // because `end()` killed one pid. The sandbox is what should stop the child existing, and this
    // is what stops it mattering if the sandbox is ever wrong again — two independent failures
    // needed instead of one. `detached: true` at spawn is what makes the group exist to kill.
    const read = beginRead({
      source: "fixture.entities",
      config: { entities: [{ n: 1 }], hangAfter: 1 },
      cursor: null,
    });
    const { pid } = await read.started();

    // The worker leads its own group, so its group id is its own pid — which is the property that
    // makes `kill(-pid)` mean "everything this read started" and nothing else.
    expect(() => process.kill(-pid, 0)).not.toThrow();

    for await (const _entity of read.entities()) break;

    await expectGone(pid);
    expect(() => process.kill(-pid, 0)).toThrow();
  });

  it("is gone even when it refuses to be asked nicely", async () => {
    // ⚠ `SIGTERM` is a request, and a worker inside a wedged C call or holding its own handler can
    // decline it. The escalation to `SIGKILL` is what makes *gone by every route out* a property
    // rather than an expectation of good behaviour — so a worker that ignores `SIGTERM` is the one
    // case that proves it.
    const read = beginRead(
      { source: "fixture.entities", config: { entities: [{ n: 1 }], hangAfter: 1, ignoreSigterm: true }, cursor: null },
      { terminationGraceMs: 250 },
    );
    const { pid } = await read.started();

    for await (const _entity of read.entities()) break;

    expect(read.exit?.signal).toBe("SIGKILL");
    await expectGone(pid);
  });

  it("is gone when the job could not even be written", async () => {
    // ⚠⚠ Found by review, and the nastiest shape in the file: the process exists from `spawn`
    // onwards, so a throw between there and the caller receiving a reference loses it entirely —
    // no reference, no `finally`, nothing anywhere to end it. Review's trigger was a `bigint`
    // cursor, which now serialises exactly (see the round-trip test above), so the trigger here is
    // the other thing `JSON.stringify` refuses. The worker was measured alive 1.5s later.
    //
    // The unclaimed clock is set far out on purpose: it must be the constructor's own guard that
    // ends this worker, not a timer that would have got there eventually anyway.
    const circular: Record<string, unknown> = { name: "a config that cannot be encoded" };
    circular.itself = circular;
    const before = new Set(liveWorkerPids());

    expect(() =>
      beginRead(
        { source: "fixture.echo", config: circular as unknown as JsonValue, cursor: null },
        { unclaimedTimeoutMs: 60_000 },
      ),
    ).toThrow(/circular/i);

    await expectNoNewWorkers(before);
  });

  it("is gone when the runtime itself dies without ending the read", async () => {
    // ⚠⚠ The route no `finally` can cover, and the one that was actually broken. The worker treats
    // EOF on fd 0 as *the runtime is gone* — but the first version tried to log that fact first,
    // and when the runtime dies every pipe closes, so the log line raised `BrokenPipeError`, killed
    // the daemon reader thread, and the worker lived on **indefinitely, holding an access token**.
    // Measured on a real orphan before the fix; measured again after, at ~0s.
    const worker = spawnWorkerDirectly({
      source: "fixture.entities",
      config: { entities: [{ n: 1 }], hangAfter: 1 },
      cursor: null,
    });
    const pid = worker.pid;
    if (pid === undefined) throw new Error("the worker did not start");
    const ended = new Promise<number | null>((resolve) => worker.on("exit", resolve));

    // Not a kill: every pipe this side holds is dropped, which is all that reaches a worker whose
    // runtime crashed — stderr included, which is what made the first version of this fail.
    dropTheChannel(worker);

    expect(await ended).toBe(70);
    await expectGone(pid);
  });

  it("is gone when nobody ever starts reading it", async () => {
    // ⚠ Found by review. `begin()` spawns and hands over the token straight away, so a caller that
    // never reaches its `for await` — an exception in between is all it takes — left a live
    // process holding a credential with no finaliser and no clock. The clock starts at `begin()`
    // and the first `entities()` cancels it, so a slow read is never the case this catches.
    const read = beginRead(
      { source: "fixture.entities", config: { entities: [{ n: 1 }], hangAfter: 1 }, cursor: null },
      { unclaimedTimeoutMs: 250 },
    );
    const { pid } = await read.started();

    await expectGone(pid);
    // And a caller that turns up late is told, rather than hanging on a worker that is not there.
    await expect(collectEntities(read)).rejects.toThrow(/ended unread/);
  });

  it("is gone when the consumer simply stops asking", async () => {
    const read = beginRead({
      source: "fixture.entities",
      config: { entities: [{ n: 1 }, { n: 2 }], hangAfter: 2 },
      cursor: null,
    });
    const { pid } = await read.started();

    for await (const _entity of read.entities()) break;

    await expectGone(pid);
  });
});

describe("two concurrent reads are two processes and cannot observe each other", () => {
  it("runs in separate interpreters, so nothing one read holds is visible to the other", async () => {
    // ⚠ This is not tidiness. Source classes hold caches on the instance, and a
    // pooled interpreter would let one Account's data outlive the job that fetched it — a
    // cross-Vault leak against a sentence in the Privacy Policy. `_TOKENS_SEEN` in the yielder is
    // that hazard in miniature: process state that a pool would share.
    const first = beginRead({ source: "fixture.echo", config: { delayMs: 400 }, cursor: null }, withToken("token-of-vault-a"));
    const second = beginRead({ source: "fixture.echo", config: { delayMs: 400 }, cursor: null }, withToken("token-of-vault-b"));

    const [a, b] = await Promise.all([first.started(), second.started()]);

    expect(a.pid).not.toBe(b.pid);
    // Both alive at the same moment — the reads genuinely overlap rather than queueing.
    expect(isAlive(a.pid)).toBe(true);
    expect(isAlive(b.pid)).toBe(true);

    const [entitiesA, entitiesB] = await Promise.all([collectEntities(first), collectEntities(second)]);
    const echoA = entitiesA[0] as Record<string, unknown>;
    const echoB = entitiesB[0] as Record<string, unknown>;

    expect(echoA.pid).toBe(a.pid);
    expect(echoB.pid).toBe(b.pid);
    expect(echoA.tokensSeenInThisProcess).toEqual(["token-of-vault-a"]);
    expect(echoB.tokensSeenInThisProcess).toEqual(["token-of-vault-b"]);

    await Promise.all([expectGone(a.pid), expectGone(b.pid)]);
  });

  it("gives the worker an environment we built rather than the one this server holds", async () => {
    // ⚠ `spawn` inherits `process.env` by default, and this process's environment holds
    // `CREDENTIAL_ENCRYPTION_KEY`, `SESSION_SECRET` and the Source OAuth client secret, so none of
    // them is handed to the worker. ⚠ It can still read them from
    // `/proc/1/environ` as the same uid — interception is Python-level.
    process.env.MOAT8_A_SECRET_THE_WORKER_MUST_NOT_SEE = "swordfish";
    try {
      const read = beginRead({ source: "fixture.echo", config: {}, cursor: null });
      const echo = (await collectEntities(read))[0] as { environmentKeys: string[] };

      expect(echo.environmentKeys).not.toContain("MOAT8_A_SECRET_THE_WORKER_MUST_NOT_SEE");
      // Everything the worker holds, bar what the platform injects into any child it spawns
      // (`LC_CTYPE` and `__CF_USER_TEXT_ENCODING` on darwin), was put there by this channel.
      const ours = echo.environmentKeys.filter((key) => !/^(LC_|LANG$|__CF_)/.test(key));
      expect(ours).toEqual(["PATH", "PYTHONDONTWRITEBYTECODE", "PYTHONIOENCODING", "PYTHONPATH", "PYTHONUNBUFFERED"]);
    } finally {
      delete process.env.MOAT8_A_SECRET_THE_WORKER_MUST_NOT_SEE;
    }
  });
});

describe("an experimental read has a wall clock [airweave-all-sources spec §4]", () => {
  // The interpreter by absolute path: a read spawns with the fork's environment, which has no `PATH`.
  const python = execFileSync(workerPython(), ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();

  interface HangingRead {
    /** Resolves once the first entity is through: the worker is running and any clock is armed. */
    readonly first: Promise<void>;
    /** What the read ended with after that entity, or `undefined` for a clean end. */
    readonly next: Promise<unknown>;
    readonly settled: () => boolean;
    readonly cancel: () => void;
  }

  function hangingRead(experimental: boolean): HangingRead {
    const cancelled = new AbortController();
    const session = {
      sourceType: "fixture",
      signal: cancelled.signal,
      http: () => undefined,
      markIncomplete: () => undefined,
    } as unknown as SourceSession;
    attachVendoredAuthority(session, staticVendoredAuthority("t"));
    const dumps = vendoredEntities({
      session,
      // No checkout is needed for the fixture Sources; the directory only has to be named.
      fork: { backendDir: "/nonexistent-fork", python },
      source: "fixture.entities",
      config: { entities: [{ n: 1 }], hangAfter: 1 },
      cursor: null,
      selection: [],
      experimental,
    });
    let done = false;
    const first = dumps.next().then(() => undefined);
    const next = (async () => {
      await first;
      try {
        await dumps.next();
        return undefined;
      } catch (error) {
        return error;
      } finally {
        done = true;
      }
    })();
    return { first, next, settled: () => done, cancel: () => cancelled.abort(new Error("cancelled by the test")) };
  }

  const aFewTicks = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  it("⚠ fails a read still running after two hours, as a failed read and not a cancelled one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const read = hangingRead(true);
      await read.first;

      vi.advanceTimersByTime(EXPERIMENTAL_READ_LIMIT_MS - 1);
      await aFewTicks();
      expect(read.settled()).toBe(false);

      vi.advanceTimersByTime(1);
      const failure = await read.next;
      expect(failure).toBeInstanceOf(SourceReadAborted);
      expect((failure as SourceReadAborted).outcome.kind).toBe("fatal");
      expect((failure as SourceReadAborted).outcome.reason).toContain("2 h");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a verified Source's read no such clock", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let read: ReturnType<typeof hangingRead> | undefined;
    try {
      read = hangingRead(false);
      await read.first;
      vi.advanceTimersByTime(EXPERIMENTAL_READ_LIMIT_MS * 2);
      await aFewTicks();
      expect(read.settled()).toBe(false);
    } finally {
      vi.useRealTimers();
      read?.cancel();
      await read?.next;
    }
  });
});


it("Account deletion after vendored retry backoff stops its next dispatch and propagates the original access refusal", async () => {
  let eligible = true;
  const refused = new AccountDeleting();
  let dispatches = 0;
  const http = new BudgetedHttpTransport({
    inner: {send: async request => {
      dispatches += 1;
      throw new HttpResponseError(request, toHttpResponse(503, {}, Buffer.from("retry")));
    }},
    budget: new InMemoryRequestBudget(),
    budgetIdentity: { kind: "identified", providerAccount: "test-account", credentialOwner: null },
    declarations: {"api.test": {quota: "test", capacity: 10, refillPerMinute: 600, costPerCall: 1}},
    signal: new AbortController().signal,
    admit: async () => {if (!eligible) throw refused;},
  });
  const waits: number[] = [];
  const read = beginRead({source: "fixture.entities", config: {channelRequests: [{method: "GET", url: "https://api.test/page", headers: {}, bodyBase64: null}]}, cursor: null}, {
    http,
    sleep: async ms => {waits.push(ms); eligible = false;},
  });
  try {
    await expect(collectEntities(read)).rejects.toBe(refused);
    expect(dispatches).toBe(1);
    expect(waits).toEqual([1000]);
    expect(read.cursorOut).toBeNull();
  } finally {await read.end();}
});
