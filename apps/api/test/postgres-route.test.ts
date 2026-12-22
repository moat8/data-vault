import { describe, expect, it } from "vitest";
import { accountNameOf, routeOf } from "../src/modules/ingestion/sources/postgres/route.js";
import type { SqlTarget } from "../src/modules/ingestion/transport.js";

/**
 * **A PostgreSQL Connection is its route**: host, port and
 * database as typed, normalised, prefixed by the bastion when tunnelled. It is the `account`, the
 * budget key and the Vault folder's seed, so two spellings of one route must be one string and two
 * routes must never be.
 */

const direct = (host: string, port = 5432, database = "shop"): SqlTarget => ({ host, port, database, user: "moat8_reader", ssh: null });

describe("the route", () => {
  it("is host:port/database for a direct database", () => {
    expect(routeOf(direct("db.example.test", 5432, "shop"))).toBe("db.example.test:5432/shop");
  });

  it("lower-cases the host and strips one trailing dot, and keeps the database verbatim", () => {
    expect(routeOf(direct("DB.Example.Test.", 6432, "Shop"))).toBe("db.example.test:6432/Shop");
  });

  it("writes an IPv6 literal in brackets", () => {
    expect(routeOf(direct("2001:DB8::10"))).toBe("[2001:db8::10]:5432/shop");
  });

  it("starts ssh:// when tunnelled, so no direct route can read the same (§17 C20)", () => {
    const tunnelled: SqlTarget = {
      host: "localhost",
      port: 5432,
      database: "shop",
      user: "moat8_reader",
      ssh: { host: "Bastion.Example.Test", port: 22, user: "moat8" },
    };
    expect(routeOf(tunnelled)).toBe("ssh://bastion.example.test:22/localhost:5432/shop");
    // A direct database named `b:5432/c` on host `a`, port 22, would have collided with it unprefixed.
    expect(routeOf(direct("a", 22, "b:5432/c"))).toBe("a:22/b:5432/c");
  });

  it("is not changed by the role, which is the credential owner and not the route", () => {
    expect(routeOf({ ...direct("db.example.test"), user: "someone_else" })).toBe(routeOf(direct("db.example.test")));
  });
});

describe("the Connection's name", () => {
  it("is <database> @ <host>", () => {
    expect(accountNameOf(direct("127.0.0.1", 5435, "moat8_cust_x"))).toBe("moat8_cust_x @ 127.0.0.1");
  });

  it("names the bastion when tunnelled", () => {
    expect(
      accountNameOf({ host: "localhost", port: 5432, database: "shop", user: "r", ssh: { host: "bastion.example.test", port: 22, user: "u" } }),
    ).toBe("shop @ localhost via bastion.example.test");
  });
});
