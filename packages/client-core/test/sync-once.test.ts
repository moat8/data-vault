import { syncOnce } from "../src/sync/sync-once.js";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccountAccessSuspendedError, FakeBackend, loadState } from "@moat8/client-core";
import type { VaultBackend } from "@moat8/client-core";
import {
  FakeClock,
  forwardingTo,
  hangsUntilAborted,
  listVaultFiles,
  makeTempVault,
  readVaultFile,
  recordEvents,
  until,
  vaultDirExists,
  vaultFileExists,
  within,
} from "./support/harness.js";

/**
 * The sync engine, exercised entirely against `FakeBackend` and a temp folder — no network
 * anywhere (§8). Each test below stands for a behaviour the production CLI earned the hard
 * way, so they are written as statements about the vault, not about the code.
 */

let vault: Awaited<ReturnType<typeof makeTempVault>>;
let clock: FakeClock;

beforeEach(async () => {
  vault = await makeTempVault();
  clock = new FakeClock();
});

afterEach(async () => {
  await vault.cleanup();
});

/**
 * What a pass says about the downloads themselves.
 *
 * The engine has always reported *which* files it fetched; these are the numbers that make an
 * anomaly — a stall, a truncated payload, a manifest that pages forever — visible in a log
 * afterwards, rather than something you can only catch by watching it happen.
 */
describe("download observability", () => {
  it("reports the bytes actually written and how long the file took", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    const events = recordEvents();

    await syncOnce(backend, vault, { clock, onEvent: events.sink });

    expect(events.events).toContainEqual({
      type: "file:updated",
      path: "a.md",
      bytes: 5,
      durationMs: expect.any(Number),
    });
  });

  it("flags a payload that disagrees with the size the manifest promised", async () => {
    // The shape a truncated export or an error page served as content actually takes: the
    // bytes arrive cleanly, so nothing throws, and only the count gives it away.
    const backend = new FakeBackend();
    backend.putFile("big.md", { content: "tiny", sizeBytes: 4_000_000 });
    const events = recordEvents();

    const result = await syncOnce(backend, vault, { clock, onEvent: events.sink });

    expect(events.events).toContainEqual({
      type: "file:size-mismatch",
      path: "big.md",
      expectedBytes: 4_000_000,
      actualBytes: 4,
      source: "manifest",
    });
    // Still accepted: this is a signal, not a verdict. Refusing it would strand the Vault on
    // a file the server is perfectly happy to keep serving.
    expect(result.downloaded).toBe(1);
    expect(await readVaultFile(vault, "big.md")).toBe("tiny");
  });

  it("stays quiet when the size is exactly what was promised", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    const events = recordEvents();

    await syncOnce(backend, vault, { clock, onEvent: events.sink });

    expect(events.events.filter((event) => event.type === "file:size-mismatch")).toEqual([]);
  });

  it("narrates manifest paging, which happens before a sync appears to start at all", async () => {
    const backend = new FakeBackend(
      Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.md`, `body ${i}`])),
    );
    backend.pageSize = 2;
    const events = recordEvents();

    await syncOnce(backend, vault, { clock, onEvent: events.sink });

    expect(events.events.filter((event) => event.type === "manifest:page")).toEqual([
      expect.objectContaining({ page: 1, items: 2, total: 2, hasMore: true }),
      expect.objectContaining({ page: 2, items: 2, total: 4, hasMore: true }),
      expect.objectContaining({ page: 3, items: 1, total: 5, hasMore: false }),
    ]);
  });
});

describe("first sync", () => {
  it("downloads every file in the manifest", async () => {
    const backend = new FakeBackend({ "a.md": "alpha", "notes/b.md": "beta" });

    const result = await syncOnce(backend, vault, { clock });

    expect(result.downloaded).toBe(2);
    expect(result.skipped).toBe(0);
    expect(await readVaultFile(vault, "a.md")).toBe("alpha");
    expect(await readVaultFile(vault, path.join("notes", "b.md"))).toBe("beta");
  });

  it("records what it has, so the next pass has something to diff against", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });

    await syncOnce(backend, vault, { clock });
    const state = await loadState(vault.path);

    expect(Object.keys(state.files)).toEqual(["a.md"]);
    expect(state.manifestVersion).toBe(backend.manifestVersion);
    expect(state.lastSyncAt).not.toBeNull();
  });
});

describe("incremental diff", () => {
  it("skips files whose content hash is unchanged", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    await syncOnce(backend, vault, { clock });
    backend.downloadedPaths.length = 0;

    const result = await syncOnce(backend, vault, { clock });

    expect(result.skipped).toBe(1);
    expect(result.downloaded).toBe(0);
    expect(backend.downloadedPaths).toEqual([]);
  });

  it("re-downloads a file whose content changed", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    await syncOnce(backend, vault, { clock });

    backend.putFile("a.md", { content: "alpha, revised" });
    const result = await syncOnce(backend, vault, { clock });

    expect(result.downloaded).toBe(1);
    expect(await readVaultFile(vault, "a.md")).toBe("alpha, revised");
  });

  it("removes a file that left the manifest — the only way a deletion ever arrives", async () => {
    // There is no tombstone to react to: the new server's Manifest is reconciled, a tombstone is
    // transient server-side, and a Device learns about a deletion by not being told about the file. Which is what makes the safety floor below load-bearing.
    const backend = new FakeBackend({ "a.md": "alpha", "b.md": "beta" });
    await syncOnce(backend, vault, { clock });

    backend.forget("b.md");
    const result = await syncOnce(backend, vault, { clock });

    expect(result.deleted).toBe(1);
    expect(await vaultFileExists(vault, "b.md")).toBe(false);
    expect(await listVaultFiles(vault)).toEqual(["a.md"]);
    expect(Object.keys((await loadState(vault.path)).files)).toEqual(["a.md"]);
  });
});

/**
 * A deletion takes its folder with it, and every folder that leaves empty — Source-agnostic,
 * because a disconnect or a renamed folder leaves the same shells behind.
 */
describe("folder cleanup on removal", () => {
  it("removes every folder a nested file's removal leaves empty, up to the Vault root", async () => {
    const backend = new FakeBackend({ "a/b/c/f.md": "leaf" });
    await syncOnce(backend, vault, { clock });

    backend.forget("a/b/c/f.md");
    // A lone file is the whole Vault, so deleting it is a 100% wipe — the mass-deletion floor
    // defers once and confirms on the next identical pass.
    await syncOnce(backend, vault, { clock });
    await syncOnce(backend, vault, { clock });

    expect(await vaultDirExists(vault, path.join("a", "b", "c"))).toBe(false);
    expect(await vaultDirExists(vault, path.join("a", "b"))).toBe(false);
    expect(await vaultDirExists(vault, "a")).toBe(false);
  });

  it("keeps a folder, and everything above it, for a sibling file the removal did not touch", async () => {
    const backend = new FakeBackend({ "a/b/c/f.md": "leaf", "a/b/keep.md": "sibling" });
    await syncOnce(backend, vault, { clock });

    backend.forget("a/b/c/f.md");
    await syncOnce(backend, vault, { clock });

    expect(await vaultDirExists(vault, path.join("a", "b", "c"))).toBe(false);
    // "a/b" holds keep.md, so the climb stops there — and everything above it survives too.
    expect(await vaultFileExists(vault, path.join("a", "b", "keep.md"))).toBe(true);
    expect(await vaultDirExists(vault, path.join("a", "b"))).toBe(true);
    expect(await vaultDirExists(vault, "a")).toBe(true);
  });

  it("keeps a folder for a file the Vault never tracked, such as a stray .DS_Store", async () => {
    const backend = new FakeBackend({ "a/b/f.md": "leaf" });
    await syncOnce(backend, vault, { clock });
    await fsp.writeFile(path.join(vault.path, "a", "b", ".DS_Store"), "");

    backend.forget("a/b/f.md");
    // Same one-file-is-the-whole-Vault wipe as above: two passes to confirm.
    await syncOnce(backend, vault, { clock });
    await syncOnce(backend, vault, { clock });

    expect(await vaultDirExists(vault, path.join("a", "b"))).toBe(true);
    expect(await vaultDirExists(vault, "a")).toBe(true);
  });

  it("never removes the Vault root, even when a pass empties the whole Vault", async () => {
    const backend = new FakeBackend({ "a/b/f.md": "leaf", "top.md": "root file" });
    await syncOnce(backend, vault, { clock });

    backend.forget("a/b/f.md");
    backend.forget("top.md");
    await syncOnce(backend, vault, { clock });
    // The mass-deletion floor defers a total wipe once; the second identical pass confirms it.
    await syncOnce(backend, vault, { clock });

    expect(await listVaultFiles(vault)).toEqual([]);
    expect(await vaultDirExists(vault, "a")).toBe(false);
    expect(await vaultDirExists(vault, ".")).toBe(true);
  });
});

describe("content the Delivery Buffer does not have", () => {
  it("collects the path instead of failing the pass, and remembers nothing else about it", async () => {
    const backend = new FakeBackend({ "a.md": "alpha", "b.md": "beta" }).purge("b.md");

    const result = await syncOnce(backend, vault, { clock });

    expect(result.downloaded).toBe(1);
    expect(result.missing).toEqual(["b.md"]);
    expect(result.failed).toBe(0);
    // A list of paths, and that is all. No signature, no `retryAt`, no `firstSeenAt` — the client
    // keeps no per-file bookkeeping at all, and the record here exists so a
    // person can read it in `moat8 status`.
    expect((await loadState(vault.path)).missing).toEqual(["b.md"]);
  });

  it("asks again on the very next pass — there is no backoff left to wait out", async () => {
    const backend = new FakeBackend({ "b.md": "beta" }).purge("b.md");
    await syncOnce(backend, vault, { clock });
    backend.downloadedPaths.length = 0;

    const result = await syncOnce(backend, vault, { clock });

    // The old per-file timer made a pass skip a file it had been told to fetch. Pacing is the
    // server's now, once per pass, in the interval it names on `prepare`.
    expect(backend.downloadedPaths).toEqual(["b.md"]);
    expect(result.missing).toEqual(["b.md"]);
  });

  it("forgets a path the moment its content arrives", async () => {
    const backend = new FakeBackend({ "b.md": "beta" }).purge("b.md");
    await syncOnce(backend, vault, { clock });
    backend.purged.clear();

    const result = await syncOnce(backend, vault, { clock });

    expect(result.downloaded).toBe(1);
    expect(result.missing).toEqual([]);
    expect((await loadState(vault.path)).missing).toEqual([]);
  });

  it("treats a file that left the manifest mid-pass as something to ask the server about", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    backend.contents.delete("a.md");

    const result = await syncOnce(backend, vault, { clock });

    // The listing said it existed and the download said it did not. Which of the two is true is the
    // server's to say, and `prepare` is where it says it.
    expect(result.missing).toEqual(["a.md"]);
    expect(result.failed).toBe(0);
  });
});

describe("a file this server will never deliver", () => {
  it("reports it, remembers nothing, and does not ask the server to prepare it", async () => {
    const backend = new FakeBackend({ "huge.zip": "pretend this is 200 MB" }).oversize("huge.zip");
    const events = recordEvents();

    const result = await syncOnce(backend, vault, { clock, onEvent: events.sink });

    expect(result.tooLarge).toBe(1);
    // Not in `missing`: preparing it would produce nothing, and the honest cost of finding out
    // again is one wasted request per pass.
    expect(result.missing).toEqual([]);
    expect((await loadState(vault.path)).missing).toEqual([]);
    expect(events.events).toContainEqual(
      expect.objectContaining({ type: "file:too-large", path: "huge.zip" }),
    );
  });
});

describe("failures", () => {
  it("counts a transient download failure as repairable and keeps going", async () => {
    const backend = new FakeBackend({ "a.md": "alpha", "b.md": "beta" });
    backend.failDownloads("b.md", { status: 503, times: 99 });

    const result = await syncOnce(backend, vault, { clock });

    expect(result.downloaded).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.repairableFailed).toBe(1);
    expect(await vaultFileExists(vault, "a.md")).toBe(true);
  });

  it("does not count a permanent failure as repairable", async () => {
    const backend = new FakeBackend({ "b.md": "beta" });
    backend.failDownloads("b.md", { status: 403, times: 99 });

    const result = await syncOnce(backend, vault, { clock });

    expect(result.failed).toBe(1);
    expect(result.repairableFailed).toBe(0);
  });

  it("leaves no partial file behind when a download fails", async () => {
    const backend = new FakeBackend({ "b.md": "beta" });
    backend.failDownloads("b.md", { status: 500, times: 99 });

    await syncOnce(backend, vault, { clock });

    expect(await listVaultFiles(vault)).toEqual([]);
  });
});

/**
 * The floor, which this cutover made load-bearing.
 *
 * Deletion used to arrive as a tombstone — a line saying "this one is gone". The new server has
 * none, so **every** deletion is now inferred from absence and flows through here.
 * Two rules, and they are different in kind: one is a refusal that no number of passes overturns,
 * the other is a delay of exactly one pass.
 */
describe("the destructive-manifest safety floor", () => {
  const manyFiles = (count: number): Record<string, string> =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}.md`, `body ${i}`]));

  describe("a Manifest nothing has ever been written to", () => {
    it("deletes nothing at version 0, however long it stays there", async () => {
      const backend = new FakeBackend(manyFiles(5));
      await syncOnce(backend, vault, { clock });

      // `"0"` is the server saying *never reconciled* — not "empty". A Vault mid-first-crawl reads
      // exactly like a Vault whose files were all deleted, and this is the one marker that tells
      // them apart.
      backend.reportsVersion("0");
      for (const name of Object.keys(manyFiles(5))) backend.forget(name);
      const events = recordEvents();

      const first = await syncOnce(backend, vault, { clock, onEvent: events.sink });
      const second = await syncOnce(backend, vault, { clock });

      expect(first.cleanupSkipped).toBe(true);
      expect(second.cleanupSkipped).toBe(true);
      expect(await listVaultFiles(vault)).toHaveLength(5);
      expect(events.events).toContainEqual({
        type: "sync:cleanup-skipped",
        stale: 5,
        tracked: 5,
        reason: "never-reconciled",
      });
    });

    it("deletes nothing when the server names no version at all", async () => {
      // No adapter reports this today — `apps/api` always names a version — and the rule is kept
      // anyway: "no version" is not evidence, so a response that omits one deletes nothing.
      const backend = new FakeBackend(manyFiles(5));
      await syncOnce(backend, vault, { clock });

      backend.reportsVersion(null);
      for (const name of Object.keys(manyFiles(5))) backend.forget(name);
      const result = await syncOnce(backend, vault, { clock });

      expect(result.cleanupSkipped).toBe(true);
      expect(await listVaultFiles(vault)).toHaveLength(5);
    });
  });

  describe("a destructive cleanup is confirmed once, not refused forever", () => {
    it("empties a Vault whose only Connection was disconnected, on the second pass", async () => {
      // The case that turned the old permanent refusal into a bug: disconnecting a Connection
      // legitimately deletes 100 % of a single-Connection Vault, and a floor that never let that
      // through would leave the folder full of files the server no longer has.
      const backend = new FakeBackend(manyFiles(5));
      await syncOnce(backend, vault, { clock });
      for (const name of Object.keys(manyFiles(5))) backend.forget(name);
      const events = recordEvents();

      const first = await syncOnce(backend, vault, { clock, onEvent: events.sink });
      expect(first.cleanupSkipped).toBe(true);
      expect(first.deleted).toBe(0);
      expect(events.events).toContainEqual({
        type: "sync:cleanup-skipped",
        stale: 5,
        tracked: 5,
        reason: "unconfirmed",
      });

      const second = await syncOnce(backend, vault, { clock });

      // A truncated Manifest does not survive two passes at a stable version; a real disconnect
      // converges in exactly two.
      expect(second.cleanupSkipped).toBe(false);
      expect(second.deleted).toBe(5);
      expect(await listVaultFiles(vault)).toEqual([]);
    });

    it("defers a cleanup that would remove most of a large vault, then applies it", async () => {
      const backend = new FakeBackend(manyFiles(100));
      await syncOnce(backend, vault, { clock });
      for (let i = 0; i < 60; i += 1) backend.forget(`f${i}.md`);

      const first = await syncOnce(backend, vault, { clock });
      const second = await syncOnce(backend, vault, { clock });

      expect(first).toMatchObject({ cleanupSkipped: true, deleted: 0 });
      expect(second).toMatchObject({ cleanupSkipped: false, deleted: 60 });
      expect(await listVaultFiles(vault)).toHaveLength(40);
    });

    it.each([["19", true], ["20", false], ["21", false]] as const)("confirms deferred HTML cleanup only at the same or newer Manifest version (%s)", async (version, deferred) => {
      const backend = new FakeBackend(Object.fromEntries(Array.from({ length: 100 }, (_, i) =>
        [`archive/file-${i}.${i < 50 ? "html" : "md"}`, `saved ${i}`])));
      backend.reportsVersion("10");
      await syncOnce(backend, vault, { clock });
      for (let i = 0; i < 50; i++) backend.forget(`archive/file-${i}.html`);
      backend.reportsVersion("20");
      expect(await syncOnce(backend, vault, { clock })).toMatchObject({ deleted: 0, cleanupSkipped: true });

      backend.reportsVersion(version);
      expect(await syncOnce(backend, vault, { clock })).toMatchObject({ deleted: deferred ? 0 : 50, cleanupSkipped: deferred });
      expect(await listVaultFiles(vault)).toHaveLength(deferred ? 100 : 50);
      if (deferred) {
        backend.reportsVersion("21");
        expect(await syncOnce(backend, vault, { clock })).toMatchObject({ deleted: 50, cleanupSkipped: false });
        expect(await listVaultFiles(vault)).toHaveLength(50);
      }
    });

    it("starts the confirmation over when the stale set changes under it", async () => {
      const backend = new FakeBackend(manyFiles(100));
      await syncOnce(backend, vault, { clock });
      for (let i = 0; i < 60; i += 1) backend.forget(`f${i}.md`);
      await syncOnce(backend, vault, { clock });

      // A different answer is not a confirmation of the first one — it is a new claim, and it
      // gets its own pass to be confirmed in.
      backend.forget("f60.md");
      const third = await syncOnce(backend, vault, { clock });
      const fourth = await syncOnce(backend, vault, { clock });

      expect(third).toMatchObject({ cleanupSkipped: true, deleted: 0 });
      expect(fourth).toMatchObject({ cleanupSkipped: false, deleted: 61 });
    });

    it("forgets the deferral once the Manifest stops asking for a deletion", async () => {
      const backend = new FakeBackend(manyFiles(100));
      await syncOnce(backend, vault, { clock });
      for (let i = 0; i < 60; i += 1) backend.forget(`f${i}.md`);
      await syncOnce(backend, vault, { clock });

      // The files come back — a truncated page, then a healthy one. Nothing is owed any more, and
      // the next real deletion must be confirmed from scratch rather than waved through by a
      // deferral left lying around.
      for (let i = 0; i < 60; i += 1) backend.putFile(`f${i}.md`, { content: `body ${i}` });
      await syncOnce(backend, vault, { clock });
      expect((await loadState(vault.path)).cleanupDeferred).toBeNull();

      for (let i = 0; i < 60; i += 1) backend.forget(`f${i}.md`);
      expect(await syncOnce(backend, vault, { clock })).toMatchObject({ cleanupSkipped: true });
    });
  });

  it("still performs an ordinary, proportionate cleanup in one pass", async () => {
    const backend = new FakeBackend(manyFiles(100));
    await syncOnce(backend, vault, { clock });

    for (let i = 0; i < 10; i += 1) backend.forget(`f${i}.md`);
    const result = await syncOnce(backend, vault, { clock });

    expect(result.cleanupSkipped).toBe(false);
    expect(result.deleted).toBe(10);
    expect(await listVaultFiles(vault)).toHaveLength(90);
  });
});

describe("hostile manifests", () => {
  it("refuses to write outside the Local Vault", async () => {
    const backend = new FakeBackend();
    backend.putFile("../../escaped.md", { content: "nope" });
    const events = recordEvents();

    const result = await syncOnce(backend, vault, { clock, onEvent: events.sink });

    expect(result.rejected).toBe(1);
    expect(result.downloaded).toBe(0);
    expect(await listVaultFiles(vault)).toEqual([]);
  });

  it("redirects a file aimed at our own state directory", async () => {
    const backend = new FakeBackend();
    backend.putFile(".moat8/state.json", { content: "{}" });

    await syncOnce(backend, vault, { clock });

    expect(await listVaultFiles(vault)).toEqual([path.join("_moat8-source", "state.json")]);
    // The real state file is intact.
    expect((await loadState(vault.path)).files[path.join("_moat8-source", "state.json")] ?? null).not.toBeNull();
  });
});

describe("pagination", () => {
  it("pages through a large manifest and syncs every file", async () => {
    const backend = new FakeBackend(
      Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`f${i}.md`, `body ${i}`])),
    );
    backend.pageSize = 10;

    const result = await syncOnce(backend, vault, { clock });

    expect(result.listed).toBe(25);
    expect(result.downloaded).toBe(25);
    expect(backend.manifestRequests).toHaveLength(3);
  });
});

describe("state file resilience", () => {
  it("treats a corrupt state file as an empty one rather than refusing to sync", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    await fsp.mkdir(path.join(vault.path, ".moat8"), { recursive: true });
    await fsp.writeFile(path.join(vault.path, ".moat8", "state.json"), "{{{ not json");

    const result = await syncOnce(backend, vault, { clock });

    expect(result.downloaded).toBe(1);
  });
});

describe("cancellation", () => {
  it("stops cleanly when the caller aborts", async () => {
    const backend = new FakeBackend(
      Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.md`, `body ${i}`])),
    );
    const controller = new AbortController();
    controller.abort();

    const result = await syncOnce(backend, vault, { clock, signal: controller.signal });

    expect(result.aborted).toBe(true);
    expect(result.downloaded).toBe(0);
  });

  it("cuts a stalled download short, leaving no half-written file and counting nothing as failed", async () => {
    const backend = new FakeBackend({ "a.md": "alpha", "stuck.md": "never arrives" }).stall("stuck.md");
    const controller = new AbortController();
    const events = recordEvents();

    const pass = syncOnce(backend, vault, { clock, signal: controller.signal, onEvent: events.sink });
    await until(() => backend.downloadedPaths.includes("stuck.md"));
    controller.abort();
    const result = await within(pass);

    expect(result.aborted).toBe(true);
    // The stop is not a failed file — not in the count the delivery report carries, not in a line
    // a person reads, and not something the repair step would ask the server to prepare.
    expect(result.failed).toBe(0);
    expect(result.repairableFailed).toBe(0);
    expect(result.missing).toEqual([]);
    expect(events.events.filter((event) => event.type === "file:failed")).toEqual([]);
    // Temp-then-rename: the cut-off write leaves nothing behind, and state does not claim the file.
    expect(await listVaultFiles(vault)).not.toContainEqual(expect.stringContaining("stuck.md"));
    expect(Object.keys((await loadState(vault.path)).files)).not.toContain("stuck.md");
  });

  it("ends as a stopped pass, not an exception, when the stop lands while the Manifest is paging", async () => {
    // A previous pass put files on disk; a stop halfway through the listing must not read the
    // half-listed Manifest as an instruction to delete the rest.
    const backend = new FakeBackend(
      Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f${i}.md`, `body ${i}`])),
    );
    await syncOnce(backend, vault, { clock });
    backend.pageSize = 2;
    backend.putFile("f4.md", { content: "body 4" });

    const controller = new AbortController();
    const paging: VaultBackend = {
      ...forwardingTo(backend),
      fetchManifest: async (input, options) => {
        if (!input.cursor) return backend.fetchManifest(input);
        // The second page hangs until the stop reaches it, the way a real request would.
        const hung = hangsUntilAborted(options?.signal);
        controller.abort();
        return hung;
      },
    };

    const result = await within(syncOnce(paging, vault, { clock, signal: controller.signal }));

    expect(result.aborted).toBe(true);
    expect(result.deleted).toBe(0);
    expect(await listVaultFiles(vault)).toEqual(["f0.md", "f1.md", "f2.md", "f3.md"]);
  });
});


describe("suspension during transfer", () => {
  it("lands admitted downloads, stops new requests, preserves files and the completed version", async () => {
    const backend = new FakeBackend({ "keep.md": "old" });
    await syncOnce(backend, vault, { clock });
    const before = await loadState(vault.path);
    backend.forget("keep.md");
    backend.putFile("a.md", { content: "a" });
    backend.putFile("b.md", { content: "b" });
    backend.putFile("c.md", { content: "c" });
    const original = backend.downloadFile.bind(backend);
    const requested: string[] = [];
    backend.downloadFile = async (path, options) => {
      requested.push(path);
      if (path === "b.md") throw new AccountAccessSuspendedError("trial_expired", "https://sandbox.example.test/app/account");
      return original(path, options);
    };
    const events = recordEvents();
    await expect(syncOnce(backend, vault, { clock, concurrency: 2, onEvent: events.sink }))
      .rejects.toBeInstanceOf(AccountAccessSuspendedError);
    expect(requested).toEqual(["a.md", "b.md"]);
    expect(await readVaultFile(vault, "a.md")).toBe("a");
    expect(await readVaultFile(vault, "keep.md")).toBe("old");
    expect(await loadState(vault.path)).toMatchObject({ manifestVersion: before.manifestVersion, lastSyncAt: before.lastSyncAt });
    expect(events.events.some((event) => event.type === "sync:done")).toBe(false);
  });
});


it.each([1, 2])("preserves files and completed bookkeeping when Manifest page %i is suspended", async (suspendedPage) => {
  const backend = new FakeBackend({ "keep.md": "old" });
  await syncOnce(backend, vault, { clock });
  const before = await loadState(vault.path);
  backend.forget("keep.md").putFile("a.md", { content: "new" });
  const fetch = backend.fetchManifest.bind(backend);
  let calls = 0;
  backend.fetchManifest = async (input, options) => {
    if (++calls === suspendedPage) throw new AccountAccessSuspendedError("trial_expired", "https://sandbox.example.test/app/account");
    return { ...await fetch(input, options), nextCursor: "another-page" };
  };
  const events = recordEvents();
  await expect(syncOnce(backend, vault, { clock, onEvent: events.sink })).rejects.toBeInstanceOf(AccountAccessSuspendedError);
  expect(calls).toBe(suspendedPage);
  expect(await readVaultFile(vault, "keep.md")).toBe("old");
  expect(await loadState(vault.path)).toEqual(before);
  expect(backend.downloadedPaths).toEqual(["keep.md"]);
  expect(events.events.some((event) => event.type === "sync:done")).toBe(false);
});
