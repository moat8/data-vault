import { spawn, type ChildProcess } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build as buildWorker } from "esbuild";
import { asRelease, installStandIn, standInScript } from "./support/stand-in.js";
import { FEED_PATH, startReleaseStub } from "./support/release-stub.js";
import { withVaultLock } from "@moat8/client-core";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { bundle } from "../scripts/bundle.mjs";
import { exists } from "./support/files.js";
import { startStubServer, type StubServer } from "./support/stub-server.js";

let buildDir: string;
let file: string;
let home: string;
let server: StubServer;
let env: NodeJS.ProcessEnv;
let children: ChildProcess[];
let logs: Array<() => string>;
let downloadGate: Promise<void> | undefined;
let releaseDownload: (() => void) | undefined;
let redeemGate: Promise<void> | undefined;
let releaseRedeem: (() => void) | undefined;
let revokeGate: Promise<void> | undefined;
let releaseRevoke: (() => void) | undefined;
beforeAll(async () => {
  buildDir = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-watch-build-"));
  file = (await bundle({ outfile: path.join(buildDir, "cli.cjs"), env: {} })).outfile;
});
afterAll(async () => { await fsp.rm(buildDir, { recursive: true, force: true }); });
beforeEach(async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-watch-live-"));
  children = [];
  logs = [];
  downloadGate = undefined;
  releaseDownload = undefined;
  redeemGate = undefined;
  releaseRedeem = undefined;
  revokeGate = undefined;
  releaseRevoke = undefined;
  server = await startStubServer({
    retryAfterSeconds: 1,
    beforeDownload: () => downloadGate ?? Promise.resolve(),
    beforeRedeem: () => redeemGate ?? Promise.resolve(),
    beforeRevoke: () => revokeGate ?? Promise.resolve(),
    setupCodes: Object.fromEntries(["a", "b", "c", "a2", "b2"].map(label => [label, { vaultId: "vault_1", token: label }])),
  });
  env = { ...process.env, MOAT8_CONFIG_DIR: path.join(home, "config"), MOAT8_DIR: path.join(home, "vaults"),
    MOAT8_BASE_URL: server.url, MOAT8_NO_SELF_UPDATE: "1" };
  delete env["MOAT8_TOKEN"];
  delete env["MOAT8_SERVICE"];
});
afterEach(async () => {
  releaseDownload?.();
  releaseRedeem?.();
  releaseRevoke?.();
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = new Promise(resolve => child.once("close", resolve));
    child.kill("SIGKILL");
    await closed;
  }
  await server.close();
  await fsp.rm(home, { recursive: true, force: true });
});
function start(...args: string[]) {
  const child = spawn(process.execPath, [file, ...args], { env });
  children.push(child);
  let output = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { output += data; });
  logs.push(() => output);
  const done = new Promise<number | null>(resolve => child.once("close", resolve));
  return { child, done, output: () => output };
}
async function cli(...args: string[]) {
  const command = start(...args);
  expect(await command.done, command.output()).toBe(0);
}
const local = (label: string, name: string) => path.join(home, "vaults", label, name);
const configFile = () => path.join(home, "config", "config.json");
const pulses = (label: string) => server.requests.filter(r => r.token === label && r.path.endsWith("/pulse")).length;
async function until(check: () => boolean | Promise<boolean>, timeout = 6000) {
  const end = Date.now() + timeout;
  do {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < end);
  throw new Error(`CLI did not make the expected progress: ${logs.map(log => log()).join("\n")}`);
}
async function watch() {
  const command = start("watch");
  const before = pulses("a");
  await until(() => command.output().includes("watching") && pulses("a") > before);
  return command;
}
async function stop(command: ReturnType<typeof start>) {
  command.child.kill("SIGTERM");
  expect(await command.done, command.output()).toBe(0);
}

it("refuses overlapping install changes before redemption and watch follows the successful retry", async () => {
  await cli("enroll", "a", "--label", "a");
  const running = await watch();
  redeemGate = new Promise(resolve => { releaseRedeem = resolve; });
  const enrolling = start("enroll", "b", "--label", "b");
  await until(() => server.requests.filter(r => r.path.endsWith("/redeem")).length === 2);
  const removing = start("remove", "a");
  expect(await removing.done, removing.output()).toBe(1);
  expect(removing.output()).toContain("another CLI process is changing this install");
  const competing = start("enroll", "c", "--label", "c");
  expect(await competing.done, competing.output()).toBe(1);
  expect(competing.output()).toContain("another CLI process is changing this install");
  expect(server.requests.filter(r => r.path.endsWith("/redeem"))).toHaveLength(2);
  expect(JSON.parse(await fsp.readFile(configFile(), "utf8")).vaults.map((v: { label: string }) => v.label)).toEqual(["a"]);
  expect(Object.values(JSON.parse(await fsp.readFile(path.join(home, "config", "tokens.json"), "utf8")))).toEqual(["a"]);
  releaseRedeem?.();
  expect(await enrolling.done, enrolling.output()).toBe(0);
  await cli("remove", "a");
  await cli("enroll", "c", "--label", "c");
  const duplicate = start("enroll", "b2", "--label", "B");
  expect(await duplicate.done, duplicate.output()).toBe(1);
  expect(duplicate.output()).toContain("already connected");
  expect(server.requests.filter(r => r.path.endsWith("/redeem"))).toHaveLength(3);
  expect(JSON.parse(await fsp.readFile(configFile(), "utf8")).vaults.map((v: { label: string }) => v.label)).toEqual(["b", "c"]);
  expect(Object.values(JSON.parse(await fsp.readFile(path.join(home, "config", "tokens.json"), "utf8")))).toEqual(["b", "c"]);
  server.files.set("after-retry.md", "watch is still connected");
  await until(async () => await exists(local("b", "after-retry.md")) && await exists(local("c", "after-retry.md")));
  await stop(running);
});

it("returns from enrollment before first Sync and keeps the explicit Sync writer lease through remove rollback", async () => {
  await cli("enroll", "a", "--label", "a");
  server.files.set("slow.md", "first sync");
  downloadGate = new Promise(resolve => { releaseDownload = resolve; });
  await cli("enroll", "b", "--label", "b");
  expect(server.requests.some(r => r.path.endsWith("/download") && r.token === "b")).toBe(false);
  const syncing = start("sync", "--vault", "b");
  await until(() => server.requests.some(r => r.path.endsWith("/download") && r.token === "b"));
  await cli("remove", "a");
  const removing = start("remove", "b");
  await until(async () => JSON.parse(await fsp.readFile(configFile(), "utf8")).vaults.length === 0);
  const competing = start("enroll", "c", "--label", "c");
  expect(await competing.done, competing.output()).toBe(1);
  expect(competing.output()).toContain("another CLI process is changing this install");
  expect(await removing.done, removing.output()).toBe(1);
  expect(removing.output()).toContain("no files were deleted");
  expect(JSON.parse(await fsp.readFile(configFile(), "utf8")).vaults.map((v: { label: string }) => v.label)).toEqual(["b"]);
  expect(Object.values(JSON.parse(await fsp.readFile(path.join(home, "config", "tokens.json"), "utf8")))).toEqual(["b"]);
  releaseDownload?.();
  expect(await syncing.done, syncing.output()).toBe(0);
  expect(await fsp.readFile(local("b", "slow.md"), "utf8")).toBe("first sync");
}, 25000);

it("live enrolls B/C, keeps A, removes/re-enrolls B and survives last remove → enroll", async () => {
  await cli("enroll", "a", "--label", "a");
  const running = await watch();
  for (const label of ["b", "c"]) await cli("enroll", label, "--label", label);
  // Bytes created after both enrollment commands have exited require the persistent watch.
  server.files.set("after.md", "after enrollment");
  await until(async () => (await Promise.all(["a", "b", "c"].map(v => exists(local(v, "after.md"))))).every(Boolean));
  const a = pulses("a");
  await cli("remove", "b");
  expect(await exists(local("b", "after.md"))).toBe(true);
  const b = pulses("b");
  server.files.set("later.md", "later");
  // C landing the file does not mean A has pulsed since: wait for both.
  await until(async () => await exists(local("c", "later.md")) && pulses("a") > a);
  expect(pulses("b")).toBe(b);
  // Issue a fresh token for the same Vault/label.
  await cli("enroll", "b2", "--label", "b");
  server.files.set("reconnected.md", "new cycle");
  await until(() => exists(local("b", "reconnected.md")));
  for (const label of ["a", "b", "c"]) await cli("remove", label);
  expect(running.child.exitCode).toBeNull();
  await cli("enroll", "a2", "--label", "a");
  server.files.set("last.md", "after empty set");
  await until(() => exists(local("a", "last.md")));
  await stop(running);
}, 40000);

it("does not let a settled startup snapshot end a newly connected healthy Vault", async () => {
  await cli("enroll", "a", "--label", "a");
  const running = await watch();
  await cli("enroll", "b", "--label", "b");
  const b = pulses("b");
  await until(() => pulses("b") > b);
  server.revokeDevice("a");
  server.files.set("healthy.md", "B still runs");
  await until(() => exists(local("b", "healthy.md")));
  expect(running.child.exitCode).toBeNull();
  await stop(running);
});

it("keeps the last valid set on missing/invalid config and ignores another install/server", async () => {
  await cli("enroll", "a", "--label", "a");
  const running = await watch();
  const valid = JSON.parse(await fsp.readFile(configFile(), "utf8"));
  const bad = [null, "{broken", { ...valid, vaults: [{ label: "bad" }] },
    { ...valid, installId: "another", vaults: [] }, { ...valid, baseUrl: "http://another", vaults: [] }];
  for (const [index, value] of bad.entries()) {
    if (value === null) await fsp.rm(configFile());
    else await fsp.writeFile(configFile(), typeof value === "string" ? value : JSON.stringify(value));
    server.files.set(`valid-${index}.md`, "still syncing");
    await until(() => exists(local("a", `valid-${index}.md`)));
    expect(running.child.exitCode).toBeNull();
  }
  await fsp.writeFile(configFile(), JSON.stringify(valid));
  await stop(running);
}, 40000);


it("disconnects during an in-flight watch download and preserves files without late writes", async () => {
  server.files.set("keep.md", "keep");
  await cli("enroll", "a", "--label", "a");
  // Every watch process has to acknowledge its own stop, even if another holds the core lock.
  const first = await watch();
  const second = await watch();
  downloadGate = new Promise(resolve => { releaseDownload = resolve; });
  server.files.set("delayed.md", "delayed response");
  await until(() => server.requests.some(r => r.path.endsWith("/download") && r.token === "a" &&
    server.requests.filter(r => r.path.endsWith("/download")).length > 1));
  await cli("remove", "a");
  expect(await exists(local("a", ""))).toBe(true);
  releaseDownload?.();
  const before = pulses("a");
  // Two of the 1 s re-pulses the stub asks for: a watch that survived the purge would have pulsed.
  await new Promise(resolve => setTimeout(resolve, 2500));
  expect(pulses("a")).toBe(before);
  expect(await exists(local("a", ""))).toBe(true);
  await stop(first);
  await stop(second);
}, 25000);

it("waits actual writers and rolls removal back without deleting files while a one-shot Sync is writing", async () => {
  server.files.set("keep.md", "keep");
  await cli("enroll", "a", "--label", "a");
  await cli("sync");
  downloadGate = new Promise(resolve => { releaseDownload = resolve; });
  server.files.set("delayed.md", "slow sync");
  const sync = start("sync");
  await until(() => server.requests.filter(r => r.path.endsWith("/download")).length > 1);
  const remove = start("remove", "a");
  expect(await remove.done).toBe(1);
  expect(remove.output()).toContain("no files were deleted");
  expect(await fsp.readFile(local("a", "keep.md"), "utf8")).toBe("keep");
  expect(server.revocations).toBe(0);
  expect(JSON.parse(await fsp.readFile(configFile(), "utf8")).vaults).toHaveLength(1);
  releaseDownload?.();
  expect(await sync.done, sync.output()).toBe(0);
  await cli("remove", "a");
  expect(await exists(local("a", ""))).toBe(true);
}, 25000);

it("disconnects B and preserves its files while a selected one-shot Sync is still writing A", async () => {
  await cli("enroll", "a", "--label", "a");
  await cli("enroll", "b", "--label", "b");
  downloadGate = new Promise(resolve => { releaseDownload = resolve; });
  server.files.set("delayed.md", "selected sync");
  const sync = start("sync", "--vault", "a");
  await until(() => server.requests.some(r => r.path.endsWith("/download") && r.token === "a"));

  const remove = start("remove", "b");
  expect(await remove.done, remove.output()).toBe(0);
  expect(sync.child.exitCode).toBeNull();
  expect(await exists(local("b", ""))).toBe(true);
  expect(JSON.parse(await fsp.readFile(configFile(), "utf8")).vaults.map((v: { label: string }) => v.label)).toEqual(["a"]);
  expect(Object.values(JSON.parse(await fsp.readFile(path.join(home, "config", "tokens.json"), "utf8")))).toEqual(["a"]);
  releaseDownload?.();
  expect(await sync.done, sync.output()).toBe(0);
  expect(await fsp.readFile(local("a", "delayed.md"), "utf8")).toBe("selected sync");
  expect(await exists(local("b", ""))).toBe(true);
}, 25000);

it("keeps MOAT8_TOKEN isolated from saved membership changes", async () => {
  await cli("enroll", "a", "--label", "a");
  env["MOAT8_TOKEN"] = "headless";
  const running = start("watch");
  await until(() => server.requests.some(r => r.token === "headless" && r.path.endsWith("/pulse")));
  const before = pulses("a");
  await fsp.writeFile(configFile(), JSON.stringify({ ...JSON.parse(await fsp.readFile(configFile(), "utf8")), vaults: [] }));
  server.files.set("env.md", "environment");
  const folders = await fsp.readdir(path.join(home, "vaults"));
  const ephemeral = folders.find(folder => folder.startsWith("vault-"))!;
  await until(() => exists(local(ephemeral, "env.md")));
  expect(pulses("a")).toBe(before);
  await stop(running);
});


it("refuses stale purge even for foreign ownership or an unregistered writer holding the core lock", async () => {
  server.files.set("keep.md", "keep");
  await cli("enroll", "a", "--label", "a");
  await cli("sync");
  const ownerFile = local("a", ".moat8/owner.json");
  const owner = await fsp.readFile(ownerFile, "utf8");
  await fsp.writeFile(ownerFile, JSON.stringify({ ...JSON.parse(owner), ownerInstallId: "another-install" }));
  const foreign = start("remove", "a", "--purge");
  expect(await foreign.done).toBe(1);
  expect(foreign.output()).toContain("purge is no longer supported");
  expect(await fsp.readFile(local("a", "keep.md"), "utf8")).toBe("keep");
  await fsp.writeFile(ownerFile, owner);
  await withVaultLock(local("a", ""), async () => {
    const busy = start("remove", "a", "--purge");
    expect(await busy.done).toBe(1);
    expect(busy.output()).toContain("purge is no longer supported");
    expect(await fsp.readFile(local("a", "keep.md"), "utf8")).toBe("keep");
    expect(server.revocations).toBe(0);
  });
  await cli("remove", "a");
  expect(await exists(local("a", "keep.md"))).toBe(true);
});


it("finishes accepted enrollment after repeated SIGTERM while retaining install and writer ownership", async () => {
  redeemGate = new Promise(resolve => { releaseRedeem = resolve; });
  const enrolling = start("enroll", "a", "--label", "a");
  await until(() => server.requests.some(r => r.path.endsWith("/redeem")));
  enrolling.child.kill("SIGTERM");
  await new Promise(resolve => setTimeout(resolve, 30));
  enrolling.child.kill("SIGTERM");
  const competing = start("enroll", "b", "--label", "b");
  expect(await competing.done, competing.output()).toBe(1);
  expect(competing.output()).toContain("another CLI process is changing this install");
  expect(enrolling.child.exitCode).toBeNull();
  expect(enrolling.child.signalCode).toBeNull();
  releaseRedeem?.();
  expect(await enrolling.done, enrolling.output()).toBe(143);
  expect(JSON.parse(await fsp.readFile(configFile(), "utf8")).vaults.map((v: { label: string }) => v.label)).toEqual(["a"]);
  expect(Object.values(JSON.parse(await fsp.readFile(path.join(home, "config", "tokens.json"), "utf8")))).toEqual(["a"]);
  expect(pulses("a")).toBe(0);
  await cli("remove", "a");
});


it("postpones an update deadline in a real watch process and retains ownership through SIGTERM/remove", async () => {
  await cli("enroll", "a", "--label", "a");
  server.files.set("held.md", "completed before exit");
  const releases = await startReleaseStub();
  const old = standInScript("moat8 0.1.0");
  const binary = await installStandIn(home, "moat8", old);
  const artifact = asRelease(standInScript("moat8 0.2.0"));
  releases.routes.set("/artifact.gz", { body: artifact.gz });
  releases.routes.set(FEED_PATH, { body: { schemaVersion: 1, version: "0.2.0", artifacts: {
    "linux-x64": { url: "https://fixture.invalid/artifact.gz", sha256: artifact.sha256, size: artifact.size },
  } } });
  const entered = path.join(home, "entered");
  const release = path.join(home, "release");
  const worker = path.join(home, "shutdown-worker.cjs");
  // Only the child's clock is accelerated; it holds a real atomic write, lock and writer lease.
  const source = `
    import fsp from "node:fs/promises";
    import fs from "node:fs";
    import { setTimeout as sleep } from "node:timers/promises";
    import { watchCommand } from "./apps/cli/src/commands/watch.ts";
    import { createContext } from "./apps/cli/src/context.ts";
    import { parseArgs } from "./apps/cli/src/args.ts";
    import { createReporter } from "./apps/cli/src/output.ts";
    import { fakeUpdateHost } from "./apps/cli/test/support/stand-in.ts";
    const timer = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...args) => timer(callback, ms === 90000 ? 100 : ms, ...args);
    const rename = fsp.rename.bind(fsp);
    let held = false;
    fsp.rename = async (from, to) => {
      if (!held && String(to) === ${JSON.stringify(local("a", ".moat8/state.json"))}) {
        held = true;
        await fsp.writeFile(${JSON.stringify(entered)}, "entered");
        while (!fs.existsSync(${JSON.stringify(release)})) await sleep(10);
      }
      return rename(from, to);
    };
    const host = fakeUpdateHost({ execPath: ${JSON.stringify(binary)}, fetch: async (input, init) => {
      while (!fs.existsSync(${JSON.stringify(entered)})) await sleep(10);
      return fetch(String(input).replace("https://fixture.invalid", ${JSON.stringify(releases.url)}), init);
    } });
    (async () => {
      const context = await createContext(parseArgs(["watch"]), createReporter({ command: "moat8" }), ${JSON.stringify(releases.build("0.1.0"))});
      process.exitCode = await watchCommand(context, { updateHost: host });
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  await buildWorker({ stdin: { contents: source, resolveDir: process.cwd(), loader: "ts" },
    outfile: worker, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
    alias: { "@moat8/client-core": path.resolve("packages/client-core/src/index.ts"), "@moat8/contract": path.resolve("packages/contract/src/index.ts") } });
  const ordinaryFile = file;
  try {
    delete env["MOAT8_NO_SELF_UPDATE"];
    file = worker;
    const running = start();
    file = ordinaryFile;
    await until(() => running.output().includes("update postponed"));
    expect(await fsp.readFile(binary, "utf8")).toBe(old);
    const busy = start("sync", "--vault", "a");
    expect(await busy.done, busy.output()).toBe(1);
    expect(busy.output()).toContain("already running");
    running.child.kill("SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 25));
    running.child.kill("SIGTERM");
    const removing = start("remove", "a");
    await until(async () => JSON.parse(await fsp.readFile(configFile(), "utf8")).vaults.length === 0);
    const competing = start("enroll", "b", "--label", "b");
    expect(await competing.done, competing.output()).toBe(1);
    expect(competing.output()).toContain("another CLI process is changing this install");
    expect(running.child.exitCode).toBeNull();
    expect(running.child.signalCode).toBeNull();
    expect(removing.child.exitCode).toBeNull();
    await fsp.writeFile(release, "release");
    expect(await running.done, running.output()).toBe(0);
    expect(await removing.done, removing.output()).toBe(0);
    expect(await fsp.readFile(binary, "utf8")).toBe(old);
    expect(await exists(`${binary}.old`)).toBe(false);
    expect(pulses("a")).toBe(1);
  } finally {
    file = ordinaryFile;
    await fsp.writeFile(release, "release");
    await releases.close();
  }
});


it("drains removal credential cleanup after SIGTERM and keeps competing enrollment out", async () => {
  await cli("enroll", "a", "--label", "a");
  revokeGate = new Promise(resolve => { releaseRevoke = resolve; });
  const removing = start("remove", "a");
  await until(() => server.requests.some(r => r.path.endsWith("/revoke")));
  removing.child.kill("SIGTERM");
  await new Promise(resolve => setTimeout(resolve, 25));
  removing.child.kill("SIGTERM");
  const competing = start("enroll", "b", "--label", "b");
  expect(await competing.done, competing.output()).toBe(1);
  expect(competing.output()).toContain("another CLI process is changing this install");
  expect(removing.child.exitCode).toBeNull();
  expect(removing.child.signalCode).toBeNull();
  expect(Object.values(JSON.parse(await fsp.readFile(path.join(home, "config", "tokens.json"), "utf8")))).toEqual(["a"]);
  releaseRevoke?.();
  expect(await removing.done, removing.output()).toBe(143);
  expect(JSON.parse(await fsp.readFile(configFile(), "utf8")).vaults).toEqual([]);
  expect(JSON.parse(await fsp.readFile(path.join(home, "config", "tokens.json"), "utf8"))).toEqual({});
  await cli("enroll", "a2", "--label", "a");
});

it("resumes a historical nested binding and disconnects its parent without changing any files", async () => {
  server.files.set("keep.md", "server bytes");
  await cli("enroll", "a", "--label", "a");
  await cli("enroll", "b", "--label", "b");
  await cli("sync");
  const nested = local("a", "nested-b");
  await fsp.rename(local("b", ""), nested);
  const config = JSON.parse(await fsp.readFile(configFile(), "utf8"));
  config.vaults.find((v: { label: string }) => v.label === "b").localPath = nested;
  await fsp.writeFile(configFile(), JSON.stringify(config));
  await cli("sync", "--vault", "b"); // Existing own marker resumes despite the historical ancestor.
  await fsp.writeFile(local("a", "keep.md"), "user edit");
  await fsp.writeFile(path.join(nested, "private.txt"), "user file");
  const snapshot = async () => Object.fromEntries(await Promise.all((await fsp.readdir(local("a", ""), { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(async entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(local("a", ""), file), (await fsp.readFile(file)).toString("hex")];
    })));
  const before = await snapshot();
  const stale = start("remove", "a", "--purge");
  expect(await stale.done, stale.output()).toBe(1);
  expect(stale.output()).toContain("purge is no longer supported");
  expect(await snapshot()).toEqual(before);
  await cli("remove", "a");
  expect(await snapshot()).toEqual(before);
  expect(JSON.parse(await fsp.readFile(configFile(), "utf8")).vaults.map((v: { label: string }) => v.label)).toEqual(["b"]);
  expect(Object.values(JSON.parse(await fsp.readFile(path.join(home, "config", "tokens.json"), "utf8")))).toEqual(["b"]);
});
