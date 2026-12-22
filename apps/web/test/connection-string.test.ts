import { describe, expect, it } from "vitest";
import { readConnectionString } from "../src/dashboard/connection-string.js";

/**
 * **The paste box: a connection string fills the fields, in the browser only**. The string never reaches the server — there is no parser there (premise 6) — so what
 * this reads is exactly what the form then sends, field by field.
 *
 * Every string below is synthetic, in each provider's published shape: the hosts, users
 * and passwords are made up.
 */

describe("each provider's string reads into the right fields", () => {
  it("Neon's URI, with sslmode and another setting", () => {
    expect(
      readConnectionString(
        "postgresql://alex:AbC123dEf@ep-cool-darkness-123456.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require",
      ),
    ).toEqual({
      kind: "read",
      fields: { host: "ep-cool-darkness-123456.us-east-2.aws.neon.tech", database: "neondb", user: "alex", password: "AbC123dEf" },
      tlsMode: undefined,
      ignoredOthers: true,
    });
  });

  it("Supabase's direct URI, whose password is a placeholder left empty", () => {
    expect(readConnectionString("postgresql://postgres:[YOUR-PASSWORD]@db.abcdefghijklmnop.supabase.co:5432/postgres")).toEqual({
      kind: "read",
      fields: { host: "db.abcdefghijklmnop.supabase.co", port: 5432, database: "postgres", user: "postgres" },
      tlsMode: undefined,
      ignoredOthers: false,
    });
  });

  it("Supabase's session and transaction poolers", () => {
    for (const port of [5432, 6543]) {
      expect(
        readConnectionString(`postgresql://postgres.abcdefghijklmnop:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:${port}/postgres`),
      ).toMatchObject({
        kind: "read",
        fields: { host: "aws-0-us-east-1.pooler.supabase.com", port, database: "postgres", user: "postgres.abcdefghijklmnop" },
      });
    }
  });

  it("Heroku's postgres:// URI", () => {
    expect(
      readConnectionString("postgres://u1a2b3c4d5e6f7:p0123456789abcdef@ec2-192-0-2-10.compute-1.amazonaws.com:5432/d1a2b3c4d5e6f7"),
    ).toEqual({
      kind: "read",
      fields: {
        host: "ec2-192-0-2-10.compute-1.amazonaws.com",
        port: 5432,
        database: "d1a2b3c4d5e6f7",
        user: "u1a2b3c4d5e6f7",
        password: "p0123456789abcdef",
      },
      tlsMode: undefined,
      ignoredOthers: false,
    });
  });

  it("DigitalOcean's URI on its own port", () => {
    expect(
      readConnectionString(
        "postgresql://doadmin:AVNS_abc123xyz@db-postgresql-nyc3-12345-do-user-123456-0.b.db.ondigitalocean.com:25060/defaultdb?sslmode=require",
      ),
    ).toMatchObject({
      kind: "read",
      fields: {
        host: "db-postgresql-nyc3-12345-do-user-123456-0.b.db.ondigitalocean.com",
        port: 25060,
        database: "defaultdb",
        user: "doadmin",
        password: "AVNS_abc123xyz",
      },
      ignoredOthers: false,
    });
  });

  it("RDS's key-value string, verify-full kept and the CA path ignored", () => {
    expect(
      readConnectionString(
        "host=shop.c1a2b3c4d5e6.us-east-1.rds.amazonaws.com port=5432 dbname=shop user=moat8_reader password=s3cret sslmode=verify-full sslrootcert=/certs/global-bundle.pem",
      ),
    ).toEqual({
      kind: "read",
      fields: { host: "shop.c1a2b3c4d5e6.us-east-1.rds.amazonaws.com", port: 5432, database: "shop", user: "moat8_reader", password: "s3cret" },
      tlsMode: "verify-full",
      ignoredOthers: true,
    });
  });

  it("Cloud SQL's key-value string, verify-ca kept and the client certificate ignored", () => {
    expect(
      readConnectionString(
        "sslmode=verify-ca sslrootcert=server-ca.pem sslcert=client-cert.pem sslkey=client-key.pem hostaddr=203.0.113.10 host=203.0.113.10 port=5432 user=postgres dbname=shop",
      ),
    ).toEqual({
      kind: "read",
      fields: { host: "203.0.113.10", port: 5432, database: "shop", user: "postgres" },
      tlsMode: "verify-ca",
      ignoredOthers: true,
    });
  });

  it("Azure's key-value string, whose {placeholders} are left empty", () => {
    expect(
      readConnectionString(
        "host=shop-server.postgres.database.azure.com port=5432 dbname={your_database} user={your_username} password={your_password} sslmode=require",
      ),
    ).toEqual({
      kind: "read",
      fields: { host: "shop-server.postgres.database.azure.com", port: 5432 },
      tlsMode: undefined,
      ignoredOthers: false,
    });
  });
});

describe("the characters a password may hold survive", () => {
  it("a raw @, :, / , ? and # in a URI password, split at the last @ and the first :", () => {
    expect(readConnectionString("postgres://moat8_reader:p@ss:w/o?r#d@db.example.test:6432/shop")).toMatchObject({
      kind: "read",
      fields: { host: "db.example.test", port: 6432, database: "shop", user: "moat8_reader", password: "p@ss:w/o?r#d" },
    });
  });

  it("a raw @ followed by a / in a password, when no query holds an @", () => {
    expect(readConnectionString("postgres://reader:a@b/c@db.example.test/shop")).toMatchObject({
      kind: "read",
      fields: { host: "db.example.test", database: "shop", user: "reader", password: "a@b/c" },
    });
  });

  it("percent-encoded parts, decoded", () => {
    expect(readConnectionString("postgresql://moat8%5Freader:a%20b%27c%22d%5C@db.example.test/My%20Shop")).toMatchObject({
      kind: "read",
      fields: { user: "moat8_reader", password: `a b'c"d\\`, database: "My Shop" },
    });
  });

  it("single-quoted key-value values with \\' and \\\\, and the last sslmode winning", () => {
    expect(
      readConnectionString("host=db.example.test dbname='my shop' user=reader password='it\\'s \\\\ fine' sslmode=disable sslmode=verify-full"),
    ).toMatchObject({
      kind: "read",
      fields: { host: "db.example.test", database: "my shop", user: "reader", password: "it's \\ fine" },
      tlsMode: "verify-full",
    });
  });

  it("an IPv6 host, its brackets stripped; a leading jdbc: stripped; disable read as off", () => {
    expect(readConnectionString("jdbc:postgresql://[2001:db8::10]:5433/shop?sslmode=disable")).toEqual({
      kind: "read",
      fields: { host: "2001:db8::10", port: 5433, database: "shop" },
      tlsMode: "off",
      ignoredOthers: false,
    });
  });

  it("outer whitespace from the paste, trimmed", () => {
    expect(readConnectionString("  postgres://u:p@db.example.test/shop\n")).toMatchObject({ kind: "read" });
  });
});

describe("the shapes it will not guess at", () => {
  for (const [what, pasted] of [
    ["several hosts", "postgres://u:p@db1.example.test,db2.example.test/shop"],
    ["several hosts, key-value", "host=db1.example.test,db2.example.test dbname=shop"],
    ["an empty host", "postgres://u:p@/shop"],
    ["no host at all", "dbname=shop user=reader"],
    ["a Unix socket path", "host=/var/run/postgresql dbname=shop"],
    ["an encoded Unix socket path", "postgres://%2Fvar%2Frun%2Fpostgresql/shop"],
    ["a host in the query", "postgres://db.example.test/shop?host=/tmp"],
    ["a hostaddr in the query", "postgres://db.example.test/shop?hostaddr=192.0.2.1"],
    ["a port in the query", "postgres://db.example.test/shop?port=6432"],
    ["a dbname in the query", "postgres://db.example.test/?dbname=shop"],
    ["a user in the query", "jdbc:postgresql://db.example.test/shop?user=reader&password=p"],
    ["a password in the query", "postgres://db.example.test/shop?password=p"],
    ["a tab in the paste", "host=db.example.test\tdbname=shop"],
    ["a newline in the paste", "postgres://u:p@db.example.test/shop\npostgres://u:p@other.example.test/shop"],
    ["a port that is not a number", "postgres://u:p@db.example.test:fivefour/shop"],
    ["a broken percent-escape", "postgres://u:%E0%A4%A@db.example.test/shop"],
    ["another scheme", "mysql://u:p@db.example.test/shop"],
    ["prose", "my database is on the office server"],
    ["an unterminated quote", "host=db.example.test password='open"],
    // The last @ would sit in the query: which @ ends the userinfo cannot be told, so nothing is guessed.
    ["an @ in a query value", "postgres://reader:pw@db.example.test/shop?application_name=me@work"],
    ["an @ in a query value, and none before the host", "postgres://db.example.test/shop?application_name=me@work"],
  ] as const) {
    it(`refuses ${what}`, () => {
      expect(readConnectionString(pasted)).toEqual({ kind: "unreadable" });
    });
  }
});
