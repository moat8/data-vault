import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sanitiseSegment } from "../src/modules/export/path-rules.js";
import {
  POSTGRES_README_ID,
  parseRelationId,
  postgresConnectionSegment,
  postgresVaultPath,
  relationStableId,
} from "../src/modules/ingestion/sources/postgres/paths.js";

/**
 * **Where a relation lands, and the id that addresses it**. Every name and host is synthetic.
 */

const h8 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);

describe("a relation's stable id", () => {
  it("is schema.relation when both names are plain, whatever PostgreSQL would quote", () => {
    expect(relationStableId({ nspname: "public", relname: "orders", quoted: "public.orders" })).toBe("public.orders");
    // `user` is a reserved word: the server quotes it, and the rule is the character class, not quoting.
    expect(relationStableId({ nspname: "public", relname: "user", quoted: 'public."user"' })).toBe("public.user");
    expect(relationStableId({ nspname: "s$1", relname: "t_2", quoted: "s$1.t_2" })).toBe("s$1.t_2");
  });

  it("ends in ~ and eight hex characters of SHA-256 of the server's quoted name otherwise", () => {
    // The spec's own worked example.
    expect(relationStableId({ nspname: "public", relname: "Orders", quoted: 'public."Orders"' })).toBe("public.Orders~74e5f6f1");
    expect(relationStableId({ nspname: "Sales Team", relname: "leads", quoted: '"Sales Team".leads' })).toBe(
      `Sales Team.leads~${h8('"Sales Team".leads')}`,
    );
  });

  it("is injective over hostile names, on a case-folded disk too", () => {
    const names = [
      { nspname: "public", relname: "orders", quoted: "public.orders" },
      { nspname: "public", relname: "Orders", quoted: 'public."Orders"' },
      { nspname: "public", relname: "ORDERS", quoted: 'public."ORDERS"' },
      { nspname: "a.b", relname: "c", quoted: '"a.b".c' },
      { nspname: "a", relname: "b.c", quoted: 'a."b.c"' },
      { nspname: "public", relname: "a~b", quoted: 'public."a~b"' },
      { nspname: "public", relname: "a/b", quoted: 'public."a/b"' },
      { nspname: "public", relname: "a:b", quoted: 'public."a:b"' },
      { nspname: "public", relname: 'say "hi"', quoted: 'public."say ""hi"""' },
      { nspname: "public", relname: "日本", quoted: 'public."日本"' },
    ];
    const tokens = names.map((name) => sanitiseSegment(relationStableId(name)).toLowerCase());
    expect(new Set(tokens).size).toBe(names.length);
  });

  it("reads back: a plain id splits on its one dot, an exotic id into its readable half and hash", () => {
    expect(parseRelationId("public.orders")).toEqual({ kind: "plain", nspname: "public", relname: "orders" });
    expect(parseRelationId("public.Orders~74e5f6f1")).toEqual({ kind: "exotic", readable: "public.Orders", hash: "74e5f6f1" });
    expect(parseRelationId("public.a~b~0123abcd")).toEqual({ kind: "exotic", readable: "public.a~b", hash: "0123abcd" });
  });

  it("reads back nothing for a string no relation could have been given", () => {
    for (const id of ["README", "orders", "a.b.c", "Public.orders", "public.Orders", "public.Orders~74E5F6F1", "public.x~123", ""]) {
      expect(parseRelationId(id), id).toBeUndefined();
    }
  });
});

describe("the Connection's folder", () => {
  it("is <database>@<host>__<h8 of the whole account> for a direct route", () => {
    const account = "db.acme.test:5432/shop";
    expect(postgresConnectionSegment(account)).toBe(`shop@db.acme.test__${h8(account)}`);
  });

  it("names the SSH host when tunnelled, and keeps the database whole", () => {
    const account = "ssh://bastion.acme.test:22/localhost:5432/shop/eu";
    expect(postgresConnectionSegment(account)).toBe(`shop/eu@bastion.acme.test__${h8(account)}`);
  });

  it("keeps an IPv6 literal's brackets", () => {
    const account = "[2001:db8::1]:5432/shop";
    expect(postgresConnectionSegment(account)).toBe(`shop@[2001:db8::1]__${h8(account)}`);
  });

  it("keeps apart two ports, direct and tunnelled, and Shop beside shop on a case-folded disk", () => {
    const accounts = [
      "db.acme.test:5432/shop",
      "db.acme.test:6432/shop",
      "ssh://db.acme.test:22/db.acme.test:5432/shop",
      "db.acme.test:5432/Shop",
    ];
    const folded = accounts.map((account) => sanitiseSegment(postgresConnectionSegment(account)).toLowerCase());
    expect(new Set(folded).size).toBe(accounts.length);
  });
});

describe("a file's path", () => {
  const account = "db.acme.test:5432/shop";
  const folder = `shop@db.acme.test__${h8(account)}`;

  it("puts a relation's rows and summary side by side, named after its id, with no schema folder", () => {
    expect(postgresVaultPath(account, "public.orders", "postgresRows")).toEqual(["postgres", folder, "public.orders.csv"]);
    expect(postgresVaultPath(account, "public.Orders~74e5f6f1", "postgresSummary")).toEqual([
      "postgres",
      folder,
      "public.Orders~74e5f6f1.md",
    ]);
  });

  it("puts the README beside them", () => {
    expect(postgresVaultPath(account, POSTGRES_README_ID, "postgresReadme")).toEqual(["postgres", folder, "README.md"]);
  });
});
