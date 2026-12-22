import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { selectFlavor } from "../flavors.cjs";
import type { BuildInfo } from "../src/flavor.js";
import { run } from "../src/index.js";
import { PACKAGE_VERSION, exists } from "./support/files.js";
import { captureOutput } from "./support/output.js";
import { type StubServer, startStubServer } from "./support/stub-server.js";

/**
 * The CLI end to end, per Flavor: `run(argv, build)` against the stub server, in a temporary home
 * directory, with none of the overrides set unless a test sets them — because what is under test is
 * where a build puts things *by default*, and which name and version it goes by.
 *
 * `run()` without a build is the unbundled run, which is the prod row and `package.json`'s version.
 * The dev build is handed in as a row of the table and a version, which is exactly what the bundle
 * bakes in; `bundle.test.ts` checks the baking itself.
 */

const SETUP_CODE = "M8-4F2K-9QX7-K4TP";
const DEV_VERSION = "0.1.0-dev.42";
const devBuild: BuildInfo = { flavor: selectFlavor({ MOAT8_FLAVOR: "dev", MOAT8_DEFAULT_SERVER_URL: "https://dev.example.test" }), version: DEV_VERSION };

const OVERRIDES = ["MOAT8_CONFIG_DIR", "MOAT8_BASE_URL", "MOAT8_DIR", "MOAT8_TOKEN"] as const;

let server: StubServer;
let home: string;
let originalHome: string | undefined;
let output: string[];
let restoreOutput: () => void;

beforeEach(async () => {
  server = await startStubServer({
    setupCodes: { [SETUP_CODE]: { vaultId: "vault_1", token: "moat8_device_secret" } },
  });
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-cli-flavor-"));
  originalHome = process.env["HOME"];
  // `os.homedir()` reads `HOME` first on every POSIX system, so this is the whole of "a fresh machine".
  process.env["HOME"] = home;
  for (const name of OVERRIDES) delete process.env[name];
  ({ output, restore: restoreOutput } = captureOutput());
});

afterEach(async () => {
  restoreOutput();
  if (originalHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = originalHome;
  for (const name of OVERRIDES) delete process.env[name];
  await server.close();
  await fsp.rm(home, { recursive: true, force: true });
});

const text = (): string => output.join("");

describe("an unbundled run is the prod build", () => {

  it("sends package.json's version to the server", async () => {
    process.env["MOAT8_BASE_URL"] = server.url;
    expect(await run(["enroll", SETUP_CODE, "--label", "personal"])).toBe(0);

    expect(server.requests.length).toBeGreaterThan(0);
    for (const request of server.requests) expect(request.clientVersion).toBe(PACKAGE_VERSION);
  });

  it("keeps its config in ~/.moat8 and its Vaults in ~/Moat8Vault", async () => {
    process.env["MOAT8_BASE_URL"] = server.url;
    expect(await run(["enroll", SETUP_CODE, "--label", "personal"])).toBe(0);

    expect(await exists(path.join(home, ".moat8", "config.json"))).toBe(true);
    expect(await exists(path.join(home, "Moat8Vault", "personal", ".moat8", "owner.json"))).toBe(true);
    expect(text()).toContain("Keep it up to date in the background with: moat8 install");
  });

  it("uses the loopback server default when nothing says otherwise", async () => {
    expect(await run(["status"])).toBe(0);

    expect(text()).toContain(`moat8 ${PACKAGE_VERSION}   ·   server http://localhost:8080\n`);
    expect(await configBaseUrl(".moat8")).toBe("http://localhost:8080");
  });
});

describe("a dev build", () => {
  it("goes by moat8-dev and its own version", async () => {
    expect(await run(["--version"], devBuild)).toBe(0);
    expect(text()).toBe(`moat8-dev ${DEV_VERSION}\n`);
  });

  it("sends its dev version to the server", async () => {
    process.env["MOAT8_BASE_URL"] = server.url;
    expect(await run(["enroll", SETUP_CODE, "--label", "personal"], devBuild)).toBe(0);

    expect(server.requests.length).toBeGreaterThan(0);
    for (const request of server.requests) expect(request.clientVersion).toBe(DEV_VERSION);
  });

  it("keeps its config in ~/.moat8-dev and its Vaults in ~/Moat8Vault-Dev, never in prod's", async () => {
    process.env["MOAT8_BASE_URL"] = server.url;
    expect(await run(["enroll", SETUP_CODE, "--label", "personal"], devBuild)).toBe(0);

    expect(await exists(path.join(home, ".moat8-dev", "config.json"))).toBe(true);
    expect(await exists(path.join(home, ".moat8-dev", "tokens.json"))).toBe(true);
    expect(await exists(path.join(home, "Moat8Vault-Dev", "personal", ".moat8", "owner.json"))).toBe(true);
    expect(await exists(path.join(home, ".moat8"))).toBe(false);
    expect(await exists(path.join(home, "Moat8Vault"))).toBe(false);
  });

  it("uses the build server default when nothing says otherwise", async () => {
    expect(await run(["status"], devBuild)).toBe(0);

    expect(text()).toContain(`moat8-dev ${DEV_VERSION}   ·   server https://dev.example.test\n`);
    expect(await configBaseUrl(".moat8-dev")).toBe("https://dev.example.test");
  });

  it("falls back to its own server, not prod's, when MOAT8_BASE_URL is set but empty", async () => {
    process.env["MOAT8_BASE_URL"] = "";
    expect(await run(["status"], devBuild)).toBe(0);

    expect(text()).toContain("server https://dev.example.test\n");
  });

  it("still honours every override, with the same precedence as prod", async () => {
    process.env["MOAT8_CONFIG_DIR"] = path.join(home, "elsewhere", "config");
    process.env["MOAT8_DIR"] = path.join(home, "elsewhere", "vaults");
    // The flag outranks the environment: were the env var used, enrollment could not reach anything.
    process.env["MOAT8_BASE_URL"] = "http://127.0.0.1:9";

    expect(await run(["enroll", SETUP_CODE, "--label", "personal", "--base-url", server.url], devBuild)).toBe(0);

    expect(await exists(path.join(home, "elsewhere", "config", "config.json"))).toBe(true);
    expect(await exists(path.join(home, "elsewhere", "vaults", "personal", ".moat8", "owner.json"))).toBe(true);
    expect(await exists(path.join(home, ".moat8-dev"))).toBe(false);
    expect(await exists(path.join(home, "Moat8Vault-Dev"))).toBe(false);
  });

  it("puts a Vault under --dir ahead of MOAT8_DIR", async () => {
    process.env["MOAT8_BASE_URL"] = server.url;
    process.env["MOAT8_DIR"] = path.join(home, "from-env");
    const dir = path.join(home, "from-flag");

    expect(await run(["enroll", SETUP_CODE, "--label", "personal", "--dir", dir], devBuild)).toBe(0);

    expect(await exists(path.join(dir, "personal", ".moat8", "owner.json"))).toBe(true);
    expect(await exists(path.join(home, "from-env"))).toBe(false);
  });
});

async function configBaseUrl(configDirName: string): Promise<string> {
  const config = JSON.parse(await fsp.readFile(path.join(home, configDirName, "config.json"), "utf8")) as {
    baseUrl: string;
  };
  return config.baseUrl;
}
