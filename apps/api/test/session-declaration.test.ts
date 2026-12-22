import { describe, expect, it } from "vitest";
import { type AuthKind, connectVia, originHostSuffixOf, permissionsUrlOf, sessionLoginUrl } from "../src/modules/ingestion/auth-kind.js";
import type { SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { InvalidSourcePlugin, SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { aTestPlugin } from "./support/source-plugin.js";

/** What the platform makes of a `session` declaration. */

const LANE = { quota: "q", capacity: 4, refillPerMinute: 60, costPerCall: 1, maxInFlight: 1 };

type Session = Extract<AuthKind, { readonly kind: "session" }>;

const session = (fields: Partial<Session>): Session => ({
  kind: "session",
  loginEndpoint: "/token",
  header: "x-access-token",
  apiHosts: [],
  personSuppliedOrigin: true,
  originHostSuffix: ".store.example",
  permissionsUrl: "https://store.example/apps",
  ...fields,
});

const register = (authKind: AuthKind, budget: SourcePlugin["budget"] = { $connection: LANE }) => () =>
  new SourceRegistry().register(aTestPlugin({ authKind, budget }));

describe("a session declaration", () => {
  it("is connected by paste, revoked on the declared page, and resolves its login on the sealed origin", () => {
    const declaration = session({});

    expect(connectVia(declaration)).toBe("pasted_token");
    expect(permissionsUrlOf(declaration)).toBe("https://store.example/apps");
    expect(originHostSuffixOf(declaration)).toBe(".store.example");
    expect(sessionLoginUrl(declaration, "https://shop.store.example")).toBe("https://shop.store.example/token");
    expect(() => sessionLoginUrl(declaration, undefined)).toThrow();
  });

  it("keeps the login on the sealed origin: no protocol-relative path is declared, none resolves elsewhere", () => {
    for (const loginEndpoint of ["//other.example/token", "/\\other.example/token", "token"]) {
      expect(register(session({ loginEndpoint })), loginEndpoint).toThrow(InvalidSourcePlugin);
    }
    for (const loginEndpoint of ["//other.example/token", "/\\other.example/token"]) {
      expect(() => sessionLoginUrl(session({ loginEndpoint }), "https://shop.store.example"), loginEndpoint).toThrow();
    }
  });

  it("registers when well-formed", () => {
    expect(register(session({}))).not.toThrow();
  });

  it("refuses a relative loginEndpoint unless the person supplies the origin", () => {
    expect(register(session({ personSuppliedOrigin: undefined, originHostSuffix: undefined, apiHosts: ["api.test"] }), { "api.test": LANE })).toThrow(InvalidSourcePlugin);
  });

  it("refuses a host suffix without personSuppliedOrigin, and one that does not start with a dot", () => {
    expect(register(session({ personSuppliedOrigin: undefined, loginEndpoint: "https://p.test/token", apiHosts: ["api.test"] }), { "api.test": LANE })).toThrow(/originHostSuffix/);
    expect(register(session({ originHostSuffix: "store.example" }))).toThrow(/starts with a dot/);
    expect(register(session({ originHostSuffix: ".Store.example" }))).toThrow(/lowercase/);
  });
});
