import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CoreEvent } from "@moat8/client-core";
import { isVaultLocked, loadState } from "@moat8/client-core";
import { selectFlavor } from "../flavors.cjs";
import { bundle } from "../scripts/bundle.mjs";
import { run } from "../src/index.js";
import { createReporter } from "../src/output.js";
import { exists } from "./support/files.js";
import { captureOutput } from "./support/output.js";
import { type StubServer, startStubServer } from "./support/stub-server.js";

/**
 * The CLI, end to end: a real HTTP server, a real config directory, real files on disk.
 * The stub speaks the Device HTTP API, so the suite needs only the stub address.
 */

/**
 * The Setup code in the shape a person is actually handed: the dashboard shows
 * `M8-XXXX-XXXX-XXXX`, and that whole string — hyphens, `M8` and all — is what gets pasted after
 * `moat8 enroll`. Using the display form here is what makes this suite exercise the real argv:
 * the CLI passes the token through untouched and the server does the normalising.
 */
const SETUP_CODE = "M8-4F2K-9QX7-K4TP";
/** Well formed, and simply not a code this server knows — a mistyped paste. */
const UNKNOWN_SETUP_CODE = "M8-ZZZZ-ZZZZ-ZZZZ";

let server: StubServer;
let home: string;
let output: string[];
let restoreOutput: () => void;

beforeEach(async () => {
  server = await startStubServer({
    setupCodes: { [SETUP_CODE]: { vaultId: "vault_1", token: "moat8_device_secret" } },
  });
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-cli-test-"));
  process.env["MOAT8_CONFIG_DIR"] = path.join(home, "config");
  process.env["MOAT8_BASE_URL"] = server.url;
  delete process.env["MOAT8_TOKEN"];
  ({ output, restore: restoreOutput } = captureOutput());
});

afterEach(async () => {
  restoreOutput();
  delete process.env["MOAT8_CONFIG_DIR"];
  delete process.env["MOAT8_BASE_URL"];
  delete process.env["MOAT8_TOKEN"];
  await server.close();
  await fsp.rm(home, { recursive: true, force: true });
});

const vaultsDir = (): string => path.join(home, "vaults");
const enroll = (...extra: string[]): Promise<number> =>
  run(["enroll", SETUP_CODE, "--dir", vaultsDir(), "--label", "personal", ...extra]);

describe("moat8 enroll", () => {
  it("redeems a Setup code and saves token/config without waiting for a first Sync", async () => {
    server.files.set("gmail/hello.md", "hello from gmail");
    server.files.set("notion/page.md", "a page");

    const code = await enroll();

    expect(code).toBe(0);
    expect(await exists(path.join(vaultsDir(), "personal", "gmail", "hello.md"))).toBe(false);
    expect(server.requests.map(request => request.path)).toEqual(["/api/device/redeem"]);
    expect(await read(path.join(home, "config", "tokens.json"))).toContain("moat8_device_secret");
    expect(await read(path.join(home, "config", "config.json"))).toContain("personal");
    expect(output.join("")).toMatch(/watch/);
  });

  it("pulses once before its first explicit Sync, so the server starts reading the Sources", async () => {
    await enroll();
    await run(["sync"]);

    const paths = server.requests.map((request) => request.path);
    const firstPulse = paths.indexOf("/api/device/pulse");
    expect(firstPulse).toBeGreaterThan(paths.indexOf("/api/device/redeem"));
    expect(firstPulse).toBeLessThan(paths.indexOf("/api/device/manifest"));
    expect(output.join("")).toContain("install");
  });

  it("stores the Device token outside the config, and both files 0600", async () => {
    await enroll();

    const configPath = path.join(home, "config", "config.json");
    const tokensPath = path.join(home, "config", "tokens.json");
    // POSIX mode bits have no equivalent in Windows stat; keep checking token isolation there.
    if (process.platform !== "win32") {
      expect((await fsp.stat(configPath)).mode & 0o777).toBe(0o600);
      expect((await fsp.stat(tokensPath)).mode & 0o777).toBe(0o600);
    }
    // The token must not leak into the file that `list`/`status` read.
    expect(await read(configPath)).not.toContain("moat8_device_secret");
    expect(await read(tokensPath)).toContain("moat8_device_secret");
  });

  it("writes an ownership claim naming this install", async () => {
    await enroll();

    const claim = JSON.parse(await read(path.join(vaultsDir(), "personal", ".moat8", "owner.json"))) as {
      vaultId: string;
      clientKind: string;
    };
    expect(claim).toMatchObject({ vaultId: "vault_1", clientKind: "cli" });
  });

  it("refuses a folder already owned by another install — there is no takeover", async () => {
    await enroll();

    // A second install is exactly this: its own config directory, its own install id.
    process.env["MOAT8_CONFIG_DIR"] = path.join(home, "config-2");
    const code = await enroll();

    expect(code).toBe(1);
    expect(output.join("")).toMatch(/owned by another cli install/);
  });

  it("rejects a bad Setup code with advice rather than a status code", async () => {
    const code = await run(["enroll", UNKNOWN_SETUP_CODE, "--dir", vaultsDir()]);

    expect(code).toBe(1);
    expect(output.join("")).toMatch(/expired, or already used/);
  });

  it("refuses to connect two Vaults under one label", async () => {
    await enroll();

    const code = await enroll();

    expect(code).toBe(1);
    expect(output.join("")).toMatch(/already connected/);
  });
});

describe("moat8 sync", () => {
  it("picks up new and changed files, and removes what left the Vault", async () => {
    server.files.set("a.md", "alpha");
    server.files.set("b.md", "beta");
    await enroll();

    server.files.set("a.md", "alpha, revised");
    server.files.delete("b.md");
    server.files.set("c.md", "gamma");
    const code = await run(["sync"]);

    expect(code).toBe(0);
    expect(await read(path.join(vaultsDir(), "personal", "a.md"))).toBe("alpha, revised");
    expect(await read(path.join(vaultsDir(), "personal", "c.md"))).toBe("gamma");
    expect(await exists(path.join(vaultsDir(), "personal", "b.md"))).toBe(false);
  });

  it("repairs purged content by asking the server to prepare, then gets the file", async () => {
    server.files.set("a.md", "alpha");
    await enroll();

    server.files.set("a.md", "alpha, revised");
    server.purged.add("a.md");
    const code = await run(["sync"]);

    expect(code).toBe(0);
    expect(server.prepareCalls).toBe(1);
    expect(await read(path.join(vaultsDir(), "personal", "a.md"))).toBe("alpha, revised");
  });

  it("restores a Local Vault the user deleted — the folder is disposable", async () => {
    server.files.set("a.md", "alpha");
    await enroll();
    await fsp.rm(path.join(vaultsDir(), "personal"), { recursive: true, force: true });

    const code = await run(["sync"]);

    expect(code).toBe(0);
    expect(await read(path.join(vaultsDir(), "personal", "a.md"))).toBe("alpha");
  });

  it("says so, and fails, when nothing is connected", async () => {
    const code = await run(["sync"]);

    expect(code).toBe(1);
    expect(output.join("")).toMatch(/no Vaults connected/);
  });

  it("names the Vaults it knows when asked for one it does not", async () => {
    await enroll();

    const code = await run(["sync", "--vault", "work"]);

    expect(code).toBe(1);
    expect(output.join("")).toMatch(/no connected Vault called "work"/);
  });
});

describe("several Vaults under one install", () => {
  it.each(["personal", "PERSONAL"])("syncs only the selected Vault with selector %s without claiming others", async selector => {
    await enroll();
    await run(["enroll", SETUP_CODE, "--dir", vaultsDir(), "--label", "work"]);
    await fsp.rm(path.join(vaultsDir(), "work"), { recursive: true, force: true });
    server.files.set("selected.md", "selected Vault only");
    const before = server.requests.length;

    expect(await run(["sync", "--vault", selector])).toBe(0);

    expect(await read(path.join(vaultsDir(), "personal", "selected.md"))).toBe("selected Vault only");
    expect(await exists(path.join(vaultsDir(), "work"))).toBe(false);
    expect(server.requests.slice(before).filter(r => r.path.endsWith("/pulse"))).toHaveLength(1);
  });

  it("syncs each into its own folder, with its own claim", async () => {
    server.files.set("a.md", "alpha");
    await enroll();
    await run(["enroll", SETUP_CODE, "--dir", vaultsDir(), "--label", "work"]);

    await run(["sync"]);
    expect(await read(path.join(vaultsDir(), "personal", "a.md"))).toBe("alpha");
    expect(await read(path.join(vaultsDir(), "work", "a.md"))).toBe("alpha");
    expect(await exists(path.join(vaultsDir(), "work", ".moat8", "owner.json"))).toBe(true);
  });

  it("lists them both", async () => {
    await enroll();
    await run(["enroll", SETUP_CODE, "--dir", vaultsDir(), "--label", "work"]);
    output.length = 0;

    await run(["list"]);

    expect(output.join("")).toMatch(/personal/);
    expect(output.join("")).toMatch(/work/);
  });
});

describe("moat8 watch", () => {
  it("keeps the Local Vault current, driven by the pulse rather than a timer", async () => {
    server.files.set("a.md", "alpha");
    await enroll();
    server.files.set("b.md", "beta");
    output.length = 0;

    const watching = run(["watch"]);
    await waitFor(() => exists(path.join(vaultsDir(), "personal", "b.md")));
    process.emit("SIGINT");

    expect(await watching).toBe(0);
    // This server has a pulse and the adapter for it never degrades: a `404` here would be a wrong
    // URL or a middlebox, and a five-minute fallback would hide that as a Vault that feels slow.
    expect(server.requests.some((request) => request.path === "/api/device/pulse")).toBe(true);
    expect(output.join("")).not.toMatch(/no pulse endpoint/);
  });

  /**
   * The version floor, from the outside. The loop stops calling an API
   * it has been told not to — the failure guarded against is a client that quietly backs off and
   * keeps calling — but `watch` itself stays up: under a service manager, ending here would be a
   * crash loop that never reaches its own update check. A source run cannot update itself, so what
   * it is told is the Flavor's install line.
   */
  it("stops syncing but stays up when the server refuses this client's version, and says what to do", async () => {
    server.files.set("a.md", "alpha");
    await enroll();
    await server.close();
    server = await startStubServer({
      setupCodes: { [SETUP_CODE]: { vaultId: "vault_1", token: "moat8_device_secret" } },
      minimumClientVersion: "99.0.0",
    });
    process.env["MOAT8_BASE_URL"] = server.url;
    output.length = 0;

    let ended = false;
    const watching = run(["watch"]);
    void watching.then(() => {
      ended = true;
    });
    await waitFor(() => output.join("").includes("install a newer binary from your operator"));
    // Long enough for a loop that backed off instead of stopping to have knocked again.
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    expect(ended).toBe(false);
    expect(server.requests.filter((request) => request.path === "/api/device/pulse")).toHaveLength(1);
    expect(output.join("")).toMatch(/refuses this version/);
    expect(output.join("")).toMatch(/99\.0\.0/);
    expect(output.join("")).toContain("install a newer binary from your operator");

    process.emit("SIGINT");
    expect(await watching).toBe(0);
  });

  /**
   * Every other test here runs `watch` inside this suite's process, which the test runner keeps
   * alive — so none of them could see that nothing in `watch` itself did. Every timer it had was
   * `unref`ed, and a real process exited with 0 the moment its loops first slept: under systemd
   * that was five restarts in 50 s and a failed unit that never reached its first update check.
   */
  it("stays up in a process of its own once the loops go to sleep, and ends on SIGTERM", async () => {
    await enroll();
    const { outfile } = await bundle({ outfile: path.join(home, "moat8.cjs"), env: {} });
    const child = spawn(process.execPath, [outfile, "watch"], {
      env: {
        PATH: process.env["PATH"] ?? "",
        MOAT8_CONFIG_DIR: path.join(home, "config"),
        MOAT8_BASE_URL: server.url,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));

    try {
      await waitFor(() => stdout.includes("pulse:") || child.exitCode !== null);
      // The pulse asked for 45 s; a process with nothing keeping it up is gone well inside this.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill("SIGTERM");
    }
    // Windows terminates a subprocess on SIGTERM; POSIX delivers it to the graceful handler.
    expect(await exited).toEqual(process.platform === "win32" ? { code: null, signal: "SIGTERM" } : { code: 0, signal: null });
  });
});

/**
 * One-shot commands keep failing fast on the floor: a person is waiting at the
 * terminal, and the useful answer is the line that installs a current copy — the Flavor's own.
 */
describe("one-shot commands against a server that refuses this version", () => {
  const INSTALL = "install a newer binary from your operator";
  const refusing = async (): Promise<void> => {
    await server.close();
    server = await startStubServer({
      setupCodes: { [SETUP_CODE]: { vaultId: "vault_1", token: "moat8_device_secret" } },
      minimumClientVersion: "99.0.0",
    });
    process.env["MOAT8_BASE_URL"] = server.url;
    output.length = 0;
  };

  it("sync exits non-zero and advises a manual update", async () => {
    await enroll();
    await refusing();

    expect(await run(["sync"])).toBe(1);
    expect(output.join("")).toMatch(/too old for this server[\s\S]*99\.0\.0/);
    expect(output.join("")).toContain(INSTALL);
  });

  it("enroll exits non-zero and advises a manual update — before a Setup code is spent", async () => {
    await refusing();

    expect(await enroll()).toBe(1);
    expect(output.join("")).toMatch(/too old for this server[\s\S]*99\.0\.0/);
    expect(output.join("")).toContain(INSTALL);
    expect(await read(path.join(home, "config", "config.json"))).not.toContain("personal");
  });

  it("names the dev Flavor's install line in a dev build", async () => {
    await enroll();
    await refusing();

    const flavor = selectFlavor({ MOAT8_FLAVOR: "dev", MOAT8_CLI_RELEASES_REPO: "example-org/cli-dev" });
    expect(await run(["sync"], { flavor, version: "0.1.0" })).toBe(1);
    expect(output.join("")).toContain(`curl -fsSL ${flavor.installerUrl} | sh`);
  });
});

describe("which server this install talks to", () => {
  it("is the address alone — there is no adapter left to choose or to store", async () => {
    await enroll();
    output.length = 0;

    expect(await run(["sync"])).toBe(0);
    // The stored config names the server and nothing about how to speak to it: this client has
    // one Device API, so a `backend` key would be a choice with one option.
    expect(await read(path.join(home, "config", "config.json"))).not.toContain("backend");
    await run(["status"]);
    expect(output.join("")).toMatch(new RegExp(`server ${server.url.replace(/[.]/g, "\\.")}`));
  });
});

describe("moat8 status", () => {
  it("reports what is on disk without calling the server", async () => {
    server.files.set("a.md", "alpha");
    await enroll();
    await run(["sync"]);
    const before = server.requests.length;
    output.length = 0;

    const code = await run(["status"]);

    expect(code).toBe(0);
    expect(server.requests.length).toBe(before);
    expect(output.join("")).toMatch(/1 tracked/);
    expect(output.join("")).toMatch(/last sync: 20/);
  });
});

describe("moat8 remove", () => {
  it("disconnects a Vault but leaves the files alone by default", async () => {
    server.files.set("a.md", "alpha");
    await enroll();

    await run(["sync"]);
    const code = await run(["remove", "personal"]);

    expect(code).toBe(0);
    expect(await exists(path.join(vaultsDir(), "personal", "a.md"))).toBe(true);
    expect(await read(path.join(home, "config", "tokens.json"))).not.toContain("moat8_device_secret");
  });

  it("destroys the Device's own token on the server, not just the local copy", async () => {
    // Forgetting a token locally leaves a credential that still works to anyone who read the file
    // first. The Device revokes itself with itself.
    await enroll();

    await run(["remove", "personal"]);

    expect(server.revocations).toBe(1);
  });

  it("still disconnects when the server cannot be reached — best effort, never fatal", async () => {
    await enroll();
    await server.close();

    expect(await run(["remove", "personal"])).toBe(0);
    expect(await read(path.join(home, "config", "config.json"))).not.toContain("personal");
  });

  it.each(["--purge", "--purge=false"])("explicitly refuses the old %s flag without disconnecting or deleting files", async flag => {
    server.files.set("a.md", "alpha");
    await enroll();

    expect(await run(["remove", "personal", flag])).toBe(1);
    expect(output.join("")).toMatch(/purge.*no longer|no longer.*purge/i);
    expect(await exists(path.join(vaultsDir(), "personal"))).toBe(true);
    expect(await read(path.join(home, "config", "config.json"))).toContain("personal");
    expect(server.revocations).toBe(0);
  });

  it("refuses to remove a Vault it does not have", async () => {
    expect(await run(["remove", "ghost"])).toBe(1);
  });
});

describe("MOAT8_TOKEN (headless)", () => {
  it("syncs a pre-issued Device token without enrolling, into its own subfolder", async () => {
    server.files.set("a.md", "alpha");
    process.env["MOAT8_TOKEN"] = "moat8_device_secret";

    const code = await run(["sync", "--dir", vaultsDir()]);

    expect(code).toBe(0);
    const [folder] = await fsp.readdir(vaultsDir());
    expect(folder).toMatch(/^vault-[0-9a-f]{8}$/);
    expect(await read(path.join(vaultsDir(), folder as string, "a.md"))).toBe("alpha");
  });

  it("never writes the raw token to the config", async () => {
    process.env["MOAT8_TOKEN"] = "moat8_device_secret";
    await run(["sync", "--dir", vaultsDir()]);

    expect(await read(path.join(home, "config", "config.json"))).not.toContain("moat8_device_secret");
  });
});

describe("moat8 --help", () => {
  it("documents every command it accepts", async () => {
    await run(["--help"]);

    const text = output.join("");
    for (const command of ["enroll", "sync", "watch", "status", "list", "remove"]) {
      expect(text).toContain(command);
    }
  });

  it("fails with usage when given no command at all", async () => {
    expect(await run([])).toBe(1);
  });

  it("fails on a command it does not know", async () => {
    expect(await run(["frobnicate"])).toBe(1);
  });
});

async function read(file: string): Promise<string> {
  return fsp.readFile(file, "utf8");
}

/** Poll until a condition holds, so timing-dependent tests do not sleep a fixed guess. */
async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for the watch loop to make progress");
}

/**
 * ⚠⚠ **The sentence a person actually reads when a file never appears**.
 *
 * Until 2026-08-07 there was one line for two facts, and for one of them it was false in both
 * halves: *"gone — the server no longer has this file; removed it locally"*, printed about a
 * document sitting in somebody's Drive that we had merely failed to export, whose local copy we
 * then really did delete. This is the pair of lines that replaced it.
 */
describe("what the CLI says about a file that did not arrive", () => {
  const say = (event: CoreEvent): string => {
    const captured = captureOutput();
    try {
      createReporter({ command: "moat8" }).event(null, event);
      return captured.output.join("");
    } finally {
      captured.restore();
    }
  };

  it("keeps missing local copies and explains automatic watch resumption", () => {
    const line = say({type: "file:missing", path: "fixture/note.md"});
    expect(line).toContain("keeping any local copy");
    expect(line).toContain("watch retries when contents return");
    expect(line).not.toMatch(/removed|being prepared/);
  });

  it("reports queued files as waiting for the server", () => {
    const line = say({type: "repair:requested", missing: 2, repairableFailed: 0, queued: 2, available: 0, gone: 0, unretrievable: 0, waitMs: 30_000});
    expect(line).toContain("2 waiting for the server");
    expect(line).not.toContain("being prepared");
  });

  it("says a file was removed only when it has really left the Vault", () => {
    const line = say({ type: "file:gone", path: "google_drive/My Drive/Old notes.md" });

    expect(line).toContain("removed it locally");
    // Not *"the server no longer has this file"*: the server never had it, it indexed it. What is
    // true, and all that is true, is that it is not in this Vault any more.
    expect(line).not.toContain("no longer has this file");
  });

  it("⚠⚠ says the file is still there, and why it did not arrive — and never that it was removed", () => {
    const tooLarge = say({ type: "file:unretrievable", path: "google_drive/My Drive/Big.md", reason: "too_large" });

    expect(tooLarge).toContain("still in the source");
    expect(tooLarge).toContain("too large");
    // The words that would send somebody hunting for a file we did not touch.
    expect(tooLarge).not.toMatch(/removed|deleted|no longer/);
    // Actionable, because `too_large` is the one verdict a person can do something about.
    expect(tooLarge).toContain("Splitting it");

    const refused = say({ type: "file:unretrievable", path: "google_drive/My Drive/Locked.md", reason: "refused_by_source" });

    expect(refused).toContain("still in the source");
    expect(refused).toContain("would not hand them over");
    expect(refused).not.toMatch(/removed|deleted|no longer/);
    // ⚠ And never the provider's own sentence: the wire carries a verdict, not Google's prose, so
    // there is nothing here that a provider's copy change or a stranger's file name can reach.
    expect(refused).not.toContain("403");
  });

  it("never prints a file's name — under `watch` this output is the service's journal", () => {
    const updated = say({ type: "file:updated", path: "gmail/2026/07/Divorce papers.pdf", bytes: 10, durationMs: 1 });
    const failed = say({ type: "file:failed", path: "gmail/Offer.pdf", message: "404: gmail/Offer.pdf not found" });

    expect(updated).toMatch(/updated {2}gmail\/\[[0-9a-f]{8}\]\.pdf/);
    expect(updated).not.toMatch(/Divorce|2026/);
    // The server's words can quote the path back; they are masked too.
    expect(failed).not.toContain("Offer");
  });
});


it("one-shot Sync explains suspension, preserves files and credentials, and later recovers", async () => {
  server.files.set("keep.md", "preserved");
  expect(await enroll()).toBe(0);
  expect(await run(["sync"])).toBe(0);
  const tokens = await read(path.join(home, "config", "tokens.json"));
  const completed = await read(path.join(vaultsDir(), "personal", ".moat8", "state.json"));
  server.files.delete("keep.md");
  server.setAccessSuspended(true);
  expect(await run(["sync"])).toBe(1);
  expect(output.join("")).toContain("trial_expired");
  expect(output.join("")).toContain(`${server.url}/app/account`);
  expect(await read(path.join(vaultsDir(), "personal", "keep.md"))).toBe("preserved");
  expect(await read(path.join(home, "config", "tokens.json"))).toBe(tokens);
  expect(await read(path.join(vaultsDir(), "personal", ".moat8", "state.json"))).toBe(completed);
  server.setAccessSuspended(false);
  server.files.set("new.md", "recovered");
  expect(await run(["sync"])).toBe(0);
  expect(await read(path.join(vaultsDir(), "personal", "new.md"))).toBe("recovered");
  expect(server.requests.filter((request) => request.path === "/api/device/redeem")).toHaveLength(1);
});


it.each(["up_to_date", "behind"])("rejects a subprocess Sync while watch owns a %s cycle, including idle service writes", async status => {
  await server.close();
  let hold = false;
  const entered = deferred();
  const release = deferred();
  server = await startStubServer({
    setupCodes: { [SETUP_CODE]: { vaultId: "vault_1", token: "moat8_device_secret" } },
    beforePulse: async () => { if (hold) { entered.resolve(); await release.promise; } },
  });
  process.env["MOAT8_BASE_URL"] = server.url;
  server.files.set("a.md", "alpha");
  await enroll();
  await run(["sync"]);
  if (status === "behind") server.files.set("b.md", "beta");
  hold = true;
  const localVault = path.join(vaultsDir(), "personal");
  const stateFile = path.join(localVault, ".moat8", "state.json");
  const previous = await read(stateFile);
  const previousCheck = (await loadState(localVault)).lastSyncAt;
  const { outfile } = await bundle({ outfile: path.join(home, "moat8.cjs"), env: {} });
  const env = { PATH: process.env["PATH"] ?? "", MOAT8_CONFIG_DIR: path.join(home, "config"), MOAT8_BASE_URL: server.url };
  const watching = spawn(process.execPath, [outfile, "watch"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const watchExit = new Promise(resolve => watching.once("exit", (code, signal) => resolve({ code, signal })));
  let watchOutput = "";
  watching.stdout.on("data", chunk => { watchOutput += String(chunk); });
  watching.stderr.on("data", chunk => { watchOutput += String(chunk); });
  try {
    await entered.promise;
    const before = server.requests.length;
    const syncing = spawn(process.execPath, [outfile, "sync"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let syncOutput = "";
    syncing.stdout.on("data", chunk => { syncOutput += String(chunk); });
    syncing.stderr.on("data", chunk => { syncOutput += String(chunk); });
    const syncExit = new Promise<number | null>(resolve => syncing.once("exit", resolve));
    try {
      await waitFor(() => syncing.exitCode !== null);
      expect(await syncExit).toBe(1);
      expect(syncOutput).toMatch(/already running.*skipped/);
      expect(syncOutput).not.toMatch(/synced in/);
      expect(server.requests.length).toBe(before);
      expect(await read(stateFile)).toBe(previous);
    } finally {
      if (syncing.exitCode === null) syncing.kill("SIGKILL");
      await syncExit;
    }
    release.resolve();
    // Wait for the cycle to release its lock before inspecting its committed files. Polling the
    // index itself races Windows rename. Idle service writes now leave that index untouched.
    await waitFor(async () => !await isVaultLocked(localVault));
    expect((await loadState(localVault)).lastSyncAt).not.toBe(previousCheck);
    if (status === "up_to_date") expect(await read(stateFile)).toBe(previous);
    else expect(await read(stateFile)).not.toBe(previous);
    expect(watchOutput).toMatch(/pulse:/);
  } finally {
    release.resolve();
    watching.kill("SIGTERM");
    expect(await watchExit).toEqual(process.platform === "win32" ? { code: null, signal: "SIGTERM" } : { code: 0, signal: null });
  }
  expect(await read(path.join(vaultsDir(), "personal", "a.md"))).toBe("alpha");
  if (status === "behind") expect(await read(path.join(vaultsDir(), "personal", "b.md"))).toBe("beta");
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it("continues reading an installed connection's existing label-based credential reference", async () => {
  await enroll();
  const configFile = path.join(home, "config", "config.json");
  const tokensFile = path.join(home, "config", "tokens.json");
  const config = JSON.parse(await read(configFile));
  const tokens = JSON.parse(await read(tokensFile));
  const token = tokens[config.vaults[0].tokenRef];
  config.vaults[0].tokenRef = "personal:vault_1";
  await fsp.writeFile(configFile, JSON.stringify(config));
  await fsp.writeFile(tokensFile, JSON.stringify({ "personal:vault_1": token }));
  server.files.set("legacy.md", "existing credential still works");
  expect(await run(["sync"])).toBe(0);
  expect(await read(path.join(vaultsDir(), "personal", "legacy.md"))).toBe("existing credential still works");
});
