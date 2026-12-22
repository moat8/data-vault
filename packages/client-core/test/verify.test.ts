import { syncWithVerification } from "../src/sync/verify.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccountAccessSuspendedError, FakeBackend, loadState, saveState } from "@moat8/client-core";
import type { PrepareReport } from "@moat8/client-core";
import {
  FakeClock,
  hangsUntilAborted,
  makeTempVault,
  readVaultFile,
  recordEvents,
  vaultFileExists,
  within,
} from "./support/harness.js";

/**
 * The repair loop, after the inversion.
 *
 * Its job is unchanged — turn "the Delivery Buffer does not have this file" into "the file is on
 * disk" — but it no longer decides *how*. It reports the paths a pass could not fetch and acts on
 * the three answers that come back, and the two things it used to choose (incremental versus full,
 * and how long to wait) are the server's now.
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

describe("what a pass reports", () => {
  it("sends the paths it missed, and gets the file", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" }).purge("a.md");

    const result = await syncWithVerification(backend, vault, { clock });

    // Facts, not a policy flag: the list the pass already had, sent.
    expect(backend.prepareCalls).toEqual([{ paths: ["a.md"] }]);
    expect(result.downloaded).toBe(1);
    expect(result.missing).toEqual([]);
    // ⚠ The **stale but real** copy survives. Under `gone` it was deleted, and a person lost the
    // last version we ever managed to fetch of a document that still exists at the Source.
    expect(await readVaultFile(vault, "a.md")).toBe("alpha");
  });

  it("says nothing to the server when nothing is missing", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });

    await syncWithVerification(backend, vault, { clock });

    expect(backend.prepareCalls).toEqual([]);
  });

  it("reports every missed path, not just the first", async () => {
    const backend = new FakeBackend({ "a.md": "alpha", "b.md": "beta", "c.md": "gamma" }).purge("a.md", "c.md");

    await syncWithVerification(backend, vault, { clock, attempts: 2 });

    expect(backend.prepareCalls).toEqual([{ paths: ["a.md", "c.md"] }]);
  });

  it("chunks a list past the server's cap rather than having it refused", async () => {
    const files = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [`f${i}.md`, `body ${i}`]));
    const backend = new FakeBackend(files).purge(...Object.keys(files));
    backend.restoreOnPrepare = false;

    await syncWithVerification(backend, vault, { clock, attempts: 2 });

    // 1 000 is the server's cap, and it refuses a longer list rather than truncating it — so a
    // first sync of a Vault whose Buffer went cold must not send one.
    expect(backend.prepareCalls.map((call) => call.paths.length)).toEqual([1000, 200]);
  });

  it("chunks by body size too, so long Cyrillic paths stay under a server's default JSON limit", async () => {
    // ~120 characters, most of them two bytes in UTF-8: 1 000 of these are ~150 KB, past the
    // 100 kB an Express server refuses by default — which is how a Vault once looped on a 413.
    const dir = "Проекты/Клиенты/Отчёты за квартал/".repeat(3);
    const files = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`${dir}документ ${i}.md`, `body ${i}`]));
    const backend = new FakeBackend(files).purge(...Object.keys(files));
    backend.restoreOnPrepare = false;

    await syncWithVerification(backend, vault, { clock, attempts: 2 });

    expect(backend.prepareCalls.length).toBeGreaterThan(1);
    for (const call of backend.prepareCalls) {
      expect(Buffer.byteLength(JSON.stringify(call), "utf8")).toBeLessThanOrEqual(64 * 1024);
    }
    const sent = backend.prepareCalls.flatMap((call) => call.paths);
    expect(sent.toSorted()).toEqual(Object.keys(files).toSorted());
  });

  it("reports what is missing instead of asking, when repair is disabled", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" }).purge("a.md");

    const result = await syncWithVerification(backend, vault, { clock, noRepair: true });

    expect(backend.prepareCalls).toEqual([]);
    expect(result.missing).toEqual(["a.md"]);
  });

  it("never asks when a single attempt is configured", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" }).purge("a.md");
    backend.restoreOnPrepare = false;

    await syncWithVerification(backend, vault, { clock, attempts: 1 });

    expect(backend.prepareCalls).toEqual([]);
  });
});

describe("acting on the answer", () => {
  it("waits the interval the server named when something was queued", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" }).purge("a.md");
    backend.restoreOnPrepare = false;
    backend.prepareRetryAfterSeconds = 30;

    await syncWithVerification(backend, vault, { clock, attempts: 2 });

    expect(clock.sleeps).toEqual([30_000]);
  });

  it("falls back to its own wait when the server names none", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" }).purge("a.md");
    backend.restoreOnPrepare = false;
    backend.prepareRetryAfterSeconds = null;

    await syncWithVerification(backend, vault, { clock, attempts: 2, repairWaitMs: 45_000 });

    expect(clock.sleeps).toEqual([45_000]);
  });

  it("does not sleep at all when everything came back available", async () => {
    // The content was there after all — a race between the pass and the Buffer. Honouring an
    // interval here would be sleeping on nobody's behalf.
    const backend = new FakeBackend({ "a.md": "alpha" }).purge("a.md");
    backend.prepareRetryAfterSeconds = 300;

    const result = await syncWithVerification(backend, vault, { clock });

    expect(clock.sleeps).toEqual([]);
    expect(result.downloaded).toBe(1);
  });

  it("deletes a file the server calls `gone`, immediately, and does not sleep for it", async () => {
    const backend = new FakeBackend({ "a.md": "alpha", "b.md": "beta" });
    await syncWithVerification(backend, vault, { clock });

    // b.md changed, and its new content is not in the Buffer — so the pass reports it. Between the
    // pass and the report, a reconciliation lands and the object is no longer in the Manifest at
    // all. And `gone` is what closes it from
    // the client side without waiting for anything.
    backend.putFile("b.md", { content: "beta, revised" }).purge("b.md");
    const answer = backend.prepare.bind(backend);
    backend.prepare = async (input) => {
      backend.forget("b.md");
      return answer(input);
    };
    const events = recordEvents();

    await syncWithVerification(backend, vault, { clock, attempts: 2, onEvent: events.sink });

    expect(await vaultFileExists(vault, "b.md")).toBe(false);
    expect(Object.keys((await loadState(vault.path)).files)).toEqual(["a.md"]);
    expect((await loadState(vault.path)).missing).toEqual([]);
    // The person is told. Nothing is written in its place — no zero-byte placeholder, no side-car.
    expect(events.events).toContainEqual({ type: "file:gone", path: "b.md" });
    expect(clock.sleeps).toEqual([]);
  });

  it("deletes a `gone` file even when the safety floor would have refused to", async () => {
    // The floor exists because *absence* is ambiguous — a truncated Manifest looks exactly like a
    // real deletion. `gone` is the server naming this path in an answer about this path, so it is
    // not an inference and the floor has nothing to protect against.
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}.md`, `body ${i}`]));
    const backend = new FakeBackend(files);
    await syncWithVerification(backend, vault, { clock });

    for (const name of Object.keys(files)) backend.putFile(name, { content: `${name} v2` });
    backend.purge(...Object.keys(files));
    const answer = backend.prepare.bind(backend);
    backend.prepare = async (input) => {
      for (const name of Object.keys(files)) backend.forget(name);
      return answer(input);
    };

    await syncWithVerification(backend, vault, { clock, attempts: 2 });

    expect(Object.keys((await loadState(vault.path)).files)).toEqual([]);
  });

  it("reports the four answers it acted on", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" }).purge("a.md");
    backend.restoreOnPrepare = false;
    backend.prepareRetryAfterSeconds = 30;
    const events = recordEvents();

    await syncWithVerification(backend, vault, { clock, attempts: 2, onEvent: events.sink });

    expect(events.events).toContainEqual({
      type: "repair:requested",
      missing: 1,
      repairableFailed: 0,
      queued: 1,
      available: 0,
      gone: 0,
      unretrievable: 0,
      waitMs: 30_000,
    });
  });

  /**
   * ⚠⚠ **The one answer that must never reach `applyGone`**.
   *
   * `unretrievable` means the file is still at the Source and its content will not be handed over.
   * It arrived as `gone` until 2026-08-07, so the client deleted the local copy of a document that
   * was sitting safely in somebody's Drive — the same *could not fetch* read as *was deleted* that
   * the server's ninth outcome exists to refuse, reintroduced at the last hop by giving two facts
   * one name.
   */
  it("⚠⚠ keeps the local copy when the server says the content cannot be retrieved", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    // Sync it first, so there is a local copy with something to lose.
    await syncWithVerification(backend, vault, { clock });
    // The document then grew past what the Source will export: the Manifest still lists it, its
    // content identity moved on, and no pass will ever fetch the new bytes.
    backend.putFile("a.md", { content: "alpha, and then some" });
    backend.purge("a.md");
    backend.restoreOnPrepare = false;
    backend.prepareOutcome = { outcome: "unretrievable", unretrievableReason: "too_large" };
    const events = recordEvents();

    await syncWithVerification(backend, vault, { clock, attempts: 2, onEvent: events.sink });

    // ⚠ The **stale but real** copy survives. Under `gone` it was deleted, and a person lost the
    // last version we ever managed to fetch of a document that still exists at the Source.
    expect(await readVaultFile(vault, "a.md")).toBe("alpha");
    expect(events.events).toContainEqual({ type: "file:unretrievable", path: "a.md", reason: "too_large" });
    expect(events.events.some((event) => event.type === "file:gone")).toBe(false);
    // Nothing was queued either, so the pass does not sleep on work nobody is doing.
    expect(events.events).toContainEqual({
      type: "repair:requested",
      missing: 1,
      repairableFailed: 0,
      queued: 0,
      available: 0,
      gone: 0,
      unretrievable: 1,
      waitMs: 0,
    });
  });

  it("repairs a transient download failure too, without reporting it as missing", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    backend.failDownloads("a.md", { status: 503, times: 1 });

    const result = await syncWithVerification(backend, vault, { clock });

    // Nothing to prepare — the bytes were never said to be absent — but the pass still failed, so
    // another one runs. The list sent is empty, so no request is made at all.
    expect(backend.prepareCalls).toEqual([]);
    expect(result.downloaded).toBe(1);
  });

  it("survives a prepare request that fails outright", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" }).purge("a.md");
    backend.restoreOnPrepare = false;
    backend.prepare = async (): Promise<PrepareReport> => {
      throw new Error("prepare endpoint exploded");
    };
    const events = recordEvents();

    const result = await syncWithVerification(backend, vault, { clock, attempts: 2, onEvent: events.sink });

    expect(result.missing).toEqual(["a.md"]);
    expect(events.events.some((event) => event.type === "repair:failed")).toBe(true);
  });

  it("ends quietly when the stop lands on the prepare request — a stop is not a failed repair", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" }).purge("a.md");
    const controller = new AbortController();
    // The request hangs until the stop reaches it, the way a real one against a slow server does.
    backend.prepare = (_input, options): Promise<PrepareReport> => {
      const hung = hangsUntilAborted(options?.signal);
      controller.abort();
      return hung;
    };
    const events = recordEvents();

    const result = await within(
      syncWithVerification(backend, vault, { clock, signal: controller.signal, onEvent: events.sink }),
    );

    expect(result.aborted).toBe(true);
    expect(events.events.filter((event) => event.type === "repair:failed")).toEqual([]);
    // And no fallback wait on the way out: the stop is the end of the pass, not a pause in it.
    expect(clock.sleeps).toEqual([]);
  });

  it("retries the same file on the next pass, with nothing holding it back", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" }).purge("a.md");

    await syncWithVerification(backend, vault, { clock });

    // Two attempts at one file: the first found it absent, the second got it. There is no
    // `ignorePendingBackoff` to pass any more, because there is no backoff to ignore.
    expect(backend.downloadedPaths).toEqual(["a.md", "a.md"]);
  });
});


describe("access ending during repair", () => {
  it.each(["prepare", "verification"])("preserves the completed pass and files when %s is suspended", async (stage) => {
    const backend = new FakeBackend({ "keep.md": "old" });
    await syncWithVerification(backend, vault, { clock });
    const before = await loadState(vault.path);
    before.missing = ["pending.md"];
    await saveState(vault.path, before);
    backend.forget("keep.md");
    backend.putFile("a.md", { content: "new" });
    backend.putFile("b.md", { content: "missing" }).purge("b.md");
    const suspended = new AccountAccessSuspendedError("trial_expired", "https://sandbox.example.test/app/account");
    if (stage === "prepare") backend.prepare = async () => { throw suspended; };
    else {
      const fetch = backend.fetchManifest.bind(backend);
      let pages = 0;
      backend.fetchManifest = async (input, options) => {
        if (++pages > 1) throw suspended;
        return fetch(input, options);
      };
    }
    const events = recordEvents();
    await expect(syncWithVerification(backend, vault, { clock, onEvent: events.sink })).rejects.toBe(suspended);
    expect(await readVaultFile(vault, "keep.md")).toBe("old");
    expect(await readVaultFile(vault, "a.md")).toBe("new");
    expect(await loadState(vault.path)).toMatchObject({ manifestVersion: before.manifestVersion, lastSyncAt: before.lastSyncAt, deliveryReport: before.deliveryReport });
    expect((await loadState(vault.path)).missing).toContain("pending.md");
    expect(events.events.some((event) => event.type === "sync:done")).toBe(false);
  });
});
