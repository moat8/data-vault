import { describe, expect, it } from "vitest";
import { desktopServerConfig } from "../scripts/env.mjs";

describe("desktop server build configuration", () => {
  it.each(["http://localhost:8080", "https://vault.example.test"])("defaults to %s with visible server controls", baseUrl => {
    expect(desktopServerConfig(baseUrl, {})).toEqual({ defaultBaseUrl: baseUrl, serverConfigurable: true });
    expect(desktopServerConfig(baseUrl, { MOAT8_DEFAULT_SERVER_URL: "", MOAT8_SERVER_CONFIGURABLE: "" }))
      .toEqual({ defaultBaseUrl: baseUrl, serverConfigurable: true });
  });

  it.each(["true", "false"])("compiles a custom default and server controls = %s", configurable => {
    expect(desktopServerConfig("http://localhost:8080", {
      MOAT8_DEFAULT_SERVER_URL: " http://localhost:8787/ ", MOAT8_SERVER_CONFIGURABLE: configurable,
    })).toEqual({ defaultBaseUrl: "http://localhost:8787", serverConfigurable: configurable === "true" });
  });

  it.each(["not a URL", "/relative", "ftp://example.com", "https://user:password@example.com", "https://example.com/?a=b", "https://example.com/#a"])("rejects an invalid default: %s", value => {
    expect(() => desktopServerConfig("http://localhost:8080", { MOAT8_DEFAULT_SERVER_URL: value }))
      .toThrow(/MOAT8_DEFAULT_SERVER_URL/);
  });

  it("rejects a misspelled visibility flag", () => {
    expect(() => desktopServerConfig("http://localhost:8080", { MOAT8_SERVER_CONFIGURABLE: "flase" }))
      .toThrow(/MOAT8_SERVER_CONFIGURABLE/);
  });
});
