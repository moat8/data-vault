import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withFileLock } from "@moat8/client-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseArgs } from "../src/args.js";
import { BUILD_INFO } from "../src/build-info.js";
import { enrollCommand } from "../src/commands/enroll.js";
import { removeCommand } from "../src/commands/remove.js";
import { createContext } from "../src/context.js";
import { run } from "../src/index.js";
import { createReporter } from "../src/output.js";
import { captureOutput } from "./support/output.js";
import { startStubServer, type StubServer } from "./support/stub-server.js";

let home: string;
let server: StubServer;
let output: string[];
let restoreOutput: () => void;
beforeEach(async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-install-mutations-"));
  server = await startStubServer({ setupCodes: { a: { vaultId: "a", token: "a" }, b: { vaultId: "b", token: "b" } } });
  process.env["MOAT8_CONFIG_DIR"] = home;
  process.env["MOAT8_BASE_URL"] = server.url;
  delete process.env["MOAT8_TOKEN"];
  ({ output, restore: restoreOutput } = captureOutput());
});
afterEach(async () => {
  vi.restoreAllMocks();
  restoreOutput();
  delete process.env["MOAT8_CONFIG_DIR"];
  delete process.env["MOAT8_BASE_URL"];
  await server.close();
  await fsp.rm(home, { recursive: true, force: true });
});
const configFile = () => path.join(home, "config.json");
const readConfig = async () => JSON.parse(await fsp.readFile(configFile(), "utf8"));
const enrollArgs = (label: string) => ["enroll", label, "--label", label, "--dir", path.join(home, "vaults")];
const context = (args: string[]) => createContext(parseArgs(args), createReporter({ command: BUILD_INFO.flavor.command }), BUILD_INFO);
const redeems = () => server.requests.filter(r => r.path.endsWith("/redeem")).length;

it("enroll with an old context does not restore a removed Vault", async () => {
  expect(await run(enrollArgs("a"))).toBe(0);
  const stale = await context(enrollArgs("b"));
  expect(await run(["remove", "a"])).toBe(0);
  expect(await enrollCommand(stale)).toBe(0);
  expect((await readConfig()).vaults.map((v: { label: string }) => v.label)).toEqual(["b"]);
  expect(Object.values(JSON.parse(await fsp.readFile(path.join(home, "tokens.json"), "utf8")))).toEqual(["b"]);
});

it("checks a stale enrollment label against current membership before redeeming", async () => {
  const stale = await context(enrollArgs("a"));
  expect(await run(enrollArgs("a"))).toBe(0);
  await expect(enrollCommand(stale)).rejects.toThrow(/already connected/);
  expect(redeems()).toBe(1);
  expect((await readConfig()).vaults).toHaveLength(1);
});

it("remove with an old context preserves newly enrolled Vaults and tokens", async () => {
  expect(await run(enrollArgs("a"))).toBe(0);
  const stale = await context(["remove", "a"]);
  expect(await run(enrollArgs("b"))).toBe(0);
  expect(await removeCommand(stale)).toBe(0);
  expect((await readConfig()).vaults.map((v: { label: string }) => v.label)).toEqual(["b"]);
  expect(Object.values(JSON.parse(await fsp.readFile(path.join(home, "tokens.json"), "utf8")))).toEqual(["b"]);
});

it.each(["installId", "clientName", "baseUrl", "missing", "invalid"])("refuses stale enrollment after config %s changes before redeeming", async change => {
  const stale = await context(enrollArgs("a"));
  if (change === "missing") await fsp.rm(configFile());
  else if (change === "invalid") await fsp.writeFile(configFile(), "{broken");
  else await fsp.writeFile(configFile(), JSON.stringify({ ...await readConfig(), [change]: "changed" }));
  await expect(enrollCommand(stale)).rejects.toThrow("CLI install changed");
  expect(redeems()).toBe(0);
});

it("does not initialize a config while another process changes the install", async () => {
  await withFileLock(path.join(home, "install.lock"), async () => {
    expect(await run(["list"])).toBe(1);
    expect(output.join("\n")).toContain("another CLI process is changing this install");
    await expect(fsp.readFile(configFile())).rejects.toMatchObject({ code: "ENOENT" });
  });
  expect(await run(["list"])).toBe(0);
  expect((await readConfig()).vaults).toEqual([]);
});

it("reads config without the mutation lock and refuses a concurrent server change without losing membership", async () => {
  expect(await run(enrollArgs("a"))).toBe(0);
  const before = await readConfig();
  await withFileLock(path.join(home, "install.lock"), async () => {
    expect(await run(["list"])).toBe(0);
    expect(await run(["list", "--base-url", "https://another.example"])).toBe(1);
    expect(await readConfig()).toEqual(before);
  });
  expect(await run(["list", "--base-url", "https://another.example"])).toBe(0);
  expect(await readConfig()).toEqual({ ...before, baseUrl: "https://another.example" });
});


it.each(["token", "claim", "config"])("reports spent-code %s failures with safe credential status and nonzero exit", async phase => {
  await server.close();
  const secret = "moat8_device_failure_secret";
  const folder = path.join(home, "vaults", "a");
  server = await startStubServer({
    setupCodes: { a: { vaultId: "a", token: secret } },
    beforeRedeem: async () => { if (phase === "claim") await fsp.writeFile(path.join(folder, "user.txt"), "preserve"); },
  });
  process.env["MOAT8_BASE_URL"] = server.url;
  await context(enrollArgs("a"));
  if (phase !== "claim") {
    const rename = fsp.rename.bind(fsp);
    vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      if (String(to) === path.join(home, phase === "token" ? "tokens.json" : "config.json")) throw new Error("read-only storage");
      return rename(from, to);
    });
  }
  output.length = 0;
  expect(await run(enrollArgs("a"))).toBe(1);
  const message = output.join(" ");
  expect(message).toContain("Setup code was redeemed");
  expect(message).toContain(`incomplete (${phase})`);
  expect(message).toContain(phase === "token" ? "could not be saved" : 'stored at secret reference');
  expect(message).toMatch(/revoke this Device.*new Setup code/);
  expect(message).not.toContain(secret);
  expect(message).not.toContain('Connected "');
  expect((await readConfig()).vaults).toEqual([]);
  if (phase === "token") await expect(fsp.readFile(path.join(home, "tokens.json"))).rejects.toMatchObject({ code: "ENOENT" });
  else expect(Object.values(JSON.parse(await fsp.readFile(path.join(home, "tokens.json"), "utf8")))).toEqual([secret]);
  if (phase === "claim") expect(await fsp.readFile(path.join(folder, "user.txt"), "utf8")).toBe("preserve");
  expect(redeems()).toBe(1);
});
