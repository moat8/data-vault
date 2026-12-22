import { describe, expect, it } from "vitest";
import { InvalidConnectionHttpOrigin, connectionHttpOrigin } from "../src/modules/ingestion/connection-http-origin.js";

/** The host-suffix rule a `session` Source's `originHostSuffix` adds. */
describe("connectionHttpOrigin with a host suffix", () => {
  const suffix = ".store.example";
  const origin = (value: string, admits: (address: string) => boolean = () => false) => connectionHttpOrigin(value, admits, suffix);

  it("takes exactly one label before the suffix", () => {
    expect(origin("https://shop-1.store.example")).toBe("https://shop-1.store.example");
    expect(origin("https://Shop-1.STORE.example")).toBe("https://shop-1.store.example");
  });

  it("refuses every other host, naming the shape it wants", () => {
    for (const value of [
      "https://admin.store.example/store/acme",
      "http://acme.store.example",
      "acme.store.example",
      "https://acme.store.example:8443",
      "https://acme.store.example/?q=1",
      "https://store.example",
      "https://a.b.store.example",
      "https://shop.store.example.evil.test",
      "https://evilstore.example",
      "https://shop.other.example",
      "https://203.0.113.9",
    ]) {
      expect(() => origin(value), value).toThrow(new InvalidConnectionHttpOrigin(`This Source needs its address as https://<name>${suffix}`));
    }
  });

  it("lets a literal address the guard admits past the rule, as every fake provider is reached", () => {
    expect(origin("http://127.0.0.1:4010", (address) => address === "127.0.0.1")).toBe("http://127.0.0.1:4010");
  });

  it("changes nothing for a Source with no suffix", () => {
    expect(connectionHttpOrigin("https://anything.example.com")).toBe("https://anything.example.com");
  });
});
