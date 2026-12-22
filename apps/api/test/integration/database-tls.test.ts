import { X509Certificate } from "node:crypto";
import { connectDatabaseResponseSchema, dashboardConnectionDetailResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { CUSTOMER_DB_NAME, CUSTOMER_GUARD_ALLOW, type CustomerDatabase, createCustomerDatabase } from "../support/customer-database.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeCustomerDatabase } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { requireDatabaseUrl } from "../support/integration-env.js";
import { syntheticProviderBundle } from "../support/mint-certificate.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **TLS verifies by default and takes a pasted CA**  —
 * through the HTTP surface a browser uses, against real certificates: the customer PostgreSQL's (a
 * minted CA; SANs `IP:127.0.0.1` and `DNS:customer-db.test`) and a real server that runs `ssl = off`.
 *
 * Names reach the booted app through DNS, the network edge: this file's module graph gets a
 * `node:dns/promises` whose `Resolver` answers the synthetic names below with loopback
 * (`withCustomerDns`). The guard — its rule, its allowlist, its resolver — and the dial are production's.
 *
 * The server with `ssl = off` is the compose Postgres, our own store's server: it answers `N` to the
 * SSLRequest, before any login, so nothing of ours is read or written through it — the Testing
 * Decisions use it the same way as the plaintext server behind the bastion. The certificates a real
 * server cannot present beside its own (a trusted one for `localhost`) are `sql-opener.test.ts`'s stub.
 *
 * What it cannot prove: a provider's real chain, its CA rotation, or SNI routing at a real proxy.
 */

/** A name the customer server's certificate does not carry, answered with the server's address. */
const ELSEWHERE = "elsewhere-db.test";

vi.mock("node:dns/promises", async (importOriginal) =>
  (await import("../support/customer-database.js")).withCustomerDns(await importOriginal(), {
    "customer-db.test": ["127.0.0.1"],
    "elsewhere-db.test": ["127.0.0.1"],
  }),
);

const DATABASE_PATH = "/api/dashboard/connections/database";

describeCustomerDatabase("PostgreSQL: TLS verifies by default and takes a pasted CA", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let customer: CustomerDatabase;

  beforeAll(async () => {
    customer = await createCustomerDatabase();
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: CUSTOMER_GUARD_ALLOW.join(",") } });
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await google?.close();
    await customer?.drop();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `postgres-tls-${seq}-${newUuidV7()}`, email: `postgres-tls-${seq}@example.com` },
    });
  };

  const connect = (fixture: TestAccountFixture, overrides: Record<string, unknown>): Promise<Response> =>
    fetch(`${api.baseUrl}${DATABASE_PATH}`, {
      method: "POST",
      redirect: "manual",
      headers: {
        origin: TEST_PUBLIC_ORIGIN,
        cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
        "x-moat8-vault": fixture.browser.vault!, [CSRF_HEADER]: fixture.browser.csrf ?? "",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source_type: "postgres",
        config: {},
        database: {
          host: customer.host,
          port: customer.port,
          name: customer.database,
          user: customer.user,
          password: customer.password,
          tls: { mode: "verify-full", ca: customer.ca },
          ...overrides,
        },
      }),
    });

  const reasonOf = async (response: Response): Promise<unknown> =>
    ((await response.json()) as { details?: { reason?: unknown } }).details?.reason;

  const displayNameOf = async (fixture: TestAccountFixture, created: Response): Promise<string | null> => {
    const { connection_id } = connectDatabaseResponseSchema.parse(await created.json());
    const read = await fetch(`${api.baseUrl}/api/dashboard/connections/${connection_id}`, {
      headers: { cookie: `session=${fixture.browser.session}` },
    });
    return dashboardConnectionDetailResponseSchema.parse(await read.json()).connection.account_label;
  };

  it("verify-full: the right CA pasted connects by address and by name; none pasted is tls_untrusted", async () => {
    const fixture = await enrol();

    const byName = await connect(fixture, { host: CUSTOMER_DB_NAME });
    expect(byName.status).toBe(201);
    expect(await displayNameOf(fixture, byName)).toBe(`${customer.database} @ ${CUSTOMER_DB_NAME}`);
    // By address: the certificate's `IP:127.0.0.1` SAN is what verify-full checks a typed IP against.
    expect((await connect(fixture, {})).status).toBe(201);

    // No CA: Node's store, which never signed the minted CA.
    const untrusted = await connect(fixture, { tls: { mode: "verify-full" } });
    expect(untrusted.status).toBe(409);
    expect(await reasonOf(untrusted)).toBe("tls_untrusted");
  });

  it("NODE_TLS_REJECT_UNAUTHORIZED=0 in the process weakens nothing: still tls_untrusted, still a name mismatch", async () => {
    const fixture = await enrol();
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    try {
      expect(await reasonOf(await connect(fixture, { tls: { mode: "verify-full" } }))).toBe("tls_untrusted");
      expect(await reasonOf(await connect(fixture, { host: ELSEWHERE }))).toBe("tls_name_mismatch");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a name the certificate does not carry is tls_name_mismatch on verify-full, and connects on verify-ca", async () => {
    const fixture = await enrol();

    const mismatch = await connect(fixture, { host: ELSEWHERE });
    expect(mismatch.status).toBe(409);
    expect(await reasonOf(mismatch)).toBe("tls_name_mismatch");

    const chainOnly = await connect(fixture, { host: ELSEWHERE, tls: { mode: "verify-ca", ca: customer.ca } });
    expect(chainOnly.status).toBe(201);
    expect(await displayNameOf(fixture, chainOnly)).toBe(`${customer.database} @ ${ELSEWHERE}`);
  });

  it("encrypt connects to a server whose CA nobody pasted", async () => {
    const fixture = await enrol();
    expect((await connect(fixture, { host: CUSTOMER_DB_NAME, tls: { mode: "encrypt" } })).status).toBe(201);
  });

  it("a server with ssl = off is tls_unavailable, on a verifying mode and on encrypt", async () => {
    const fixture = await enrol();
    const plaintext = { host: "127.0.0.1", port: Number(new URL(requireDatabaseUrl()).port) };

    const verifying = await connect(fixture, plaintext);
    expect(verifying.status).toBe(409);
    expect(await reasonOf(verifying)).toBe("tls_unavailable");
    expect(await reasonOf(await connect(fixture, { ...plaintext, tls: { mode: "encrypt" } }))).toBe("tls_unavailable");
  });

  it("the RDS-shaped 108-certificate bundle, the server's CA among them, is accepted and connects", async () => {
    const fixture = await enrol();
    const commonName = new X509Certificate(customer.ca).subject.replace(/^CN=/, "");
    const bundle = syntheticProviderBundle([{ certificate: customer.ca, commonName }]);
    expect(bundle.commonNames).toHaveLength(108);

    const created = await connect(fixture, { host: CUSTOMER_DB_NAME, tls: { mode: "verify-full", ca: bundle.pem } });
    expect(created.status).toBe(201);
  });

  it("a bundle with a private key block or a garbage block after its good ones is a field error, before any socket", async () => {
    const fixture = await enrol();
    const bundle = syntheticProviderBundle([]).pem;
    const key = "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg\n-----END PRIVATE KEY-----\n";
    const garbage = "-----BEGIN CERTIFICATE-----\nTUlJQiBub3QgYSBjZXJ0aWZpY2F0ZQ==\n-----END CERTIFICATE-----\n";

    for (const ca of [`${bundle}${key}`, `${bundle}${garbage}`, `${customer.ca}${key}`]) {
      const response = await connect(fixture, { tls: { mode: "verify-full", ca } });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string; details: { issues: { path: unknown[] }[] } };
      expect(body.error).toBe("validation_failed");
      expect(body.details.issues.map((issue) => issue.path)).toEqual([["database", "tls", "ca"]]);
    }
  });
});
