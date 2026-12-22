import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
afterEach(() => vi.unstubAllEnvs());
describe("Windows install claims exactly its Flavor's URL scheme", () => {
  it.each(["prod", "dev"])("registers the %s scheme through NSIS builder configuration", (id) => {
    vi.stubEnv("MOAT8_FLAVOR", id);
    const configPath = require.resolve("../scripts/windows-builder.cjs");
    delete require.cache[configPath];
    const config = require(configPath);
    const { selectFlavor } = require("../flavors.cjs");
    const include = readFileSync(config.nsis.include, "utf8");
    expect(include).toContain(`!define MOAT8_URL_SCHEME "${selectFlavor().urlScheme}"`);
    expect(include).toContain("windows-protocol.nsh");
    expect(config.extends).toMatch(/electron-builder\.yml$/);
  });
  it("registers through the NSIS install hook and only removes its own command", () => {
    const hook = readFileSync(new URL("../scripts/windows-protocol.nsh", import.meta.url), "utf8");
    expect(hook).toContain("!macro customInstall");
    expect(hook).toContain('"URL Protocol" ""');
    expect(hook).toContain('\\shell\\open\\command"');
    expect(hook).toContain('"%1"');
    expect(hook).toContain("!macro customUnInstall");
    expect(hook).toContain("ReadRegStr");
    expect(hook).toContain('${if} $R0 ==');
  });
});
