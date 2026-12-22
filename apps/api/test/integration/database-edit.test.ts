import { X509Certificate } from "node:crypto";
import {
  catalogResponseSchema,
  connectDatabaseResponseSchema,
  connectionSchema,
  editDatabaseResponseSchema,
  rateLimitedDetailsSchema,
} from "@moat8/contract";
import pgModule from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { logsDuring } from "../support/captured-logs.js";
import { CUSTOMER_GUARD_ALLOW, type CustomerDatabase, createCustomerDatabase } from "../support/customer-database.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeCustomerDatabase } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { syntheticProviderBundle } from "../support/mint-certificate.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

const { escapeIdentifier, escapeLiteral } = pgModule;

/**
 * **A Connection is edited and repaired in place**  —
 * `POST /api/dashboard/connections/:id/database` through the HTTP surface a browser uses, against the
 * customer PostgreSQL (TLS on, the minted CA pasted with `verify-full`, dialled at `127.0.0.1`).
 *
 * The merge is proved by what the server then does with the stored document: an empty body re-probes
 * it (and names what is wrong, or brings the Connection back), an absent password is the stored one,
 * and `tls` replaces the whole block — the stored CA does not survive a new mode.
 *
 * The read that meets a rotated password (`28P01` → `needs_reconnect`). so the Connection is put on `needs_reconnect`
 * the way the lifecycle allows, and the Manifest rows a read would have landed are written as the
 * stand-in whose ids, paths and times the repair must leave alone.
 */

/** The probe window, small so one file can reach it; every other case stays well under it per Account. */
const PROBES_PER_WINDOW = 8;

describeCustomerDatabase("PostgreSQL: a Connection is edited and repaired in place", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let customer: CustomerDatabase;
  /** How many roles {@link ownRole} made. */
  let roles = 0;

  beforeAll(async () => {
    customer = await createCustomerDatabase();
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { OUTBOUND_GUARD_ALLOW: CUSTOMER_GUARD_ALLOW.join(","), DATABASE_PROBES_PER_WINDOW: String(PROBES_PER_WINDOW) },
    });
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await google?.close();
    // This file's roles first: their grants live in the database the drop removes. The abandoned-run
    // sweep finds one left behind by its prefix.
    for (let n = 1; n <= roles; n++) {
      const user = escapeIdentifier(`${customer.database}_edit${n}`);
      await customer.admin(`DROP OWNED BY ${user}`).catch(() => undefined);
      await customer.admin(`DROP ROLE IF EXISTS ${user}`).catch(() => undefined);
    }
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
      identity: { sub: `postgres-edit-${seq}-${newUuidV7()}`, email: `postgres-edit-${seq}@example.com` },
    });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  /** A role of this file's own, with the customer role's grants, so rotating its password touches nobody else. */
  const ownRole = async (): Promise<{ user: string; password: string }> => {
    roles += 1;
    const user = `${customer.database}_edit${roles}`;
    const password = `edit pass 'q' "d" \\ ${newUuidV7().slice(-12)}`;
    await customer.admin(`CREATE ROLE ${escapeIdentifier(user)} LOGIN PASSWORD ${escapeLiteral(password)}`);
    await customer.admin(`GRANT CONNECT ON DATABASE ${escapeIdentifier(customer.database)} TO ${escapeIdentifier(user)}`);
    await customer.admin(`GRANT USAGE ON SCHEMA public TO ${escapeIdentifier(user)}`);
    await customer.admin(`GRANT SELECT ON public.orders TO ${escapeIdentifier(user)}`);
    return { user, password };
  };
  /** A new password on `user`, with a space, both quotes and a backslash — none of it may reach a log line. */
  const rotate = async (user: string): Promise<string> => {
    const password = `rotated 'q' "d" \\ ${newUuidV7().slice(-12)}`;
    await customer.admin(`ALTER ROLE ${escapeIdentifier(user)} PASSWORD ${escapeLiteral(password)}`);
    return password;
  };

  /** Connects `user` directly with `verify-full` and the minted CA, and answers the Connection's id. */
  const connectAs = async (fixture: TestAccountFixture, login: { user: string; password: string }): Promise<string> => {
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections/database", {
      source_type: "postgres",
      config: {},
      database: {
        host: customer.host,
        port: customer.port,
        name: customer.database,
        user: login.user,
        password: login.password,
        tls: { mode: "verify-full", ca: customer.ca },
      },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return connectDatabaseResponseSchema.parse(await response.json()).connection_id;
  };

  const edit = (fixture: TestAccountFixture, connectionId: string, body: Record<string, unknown>): Promise<Response> =>
    asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/database`, body);

  const viewOf = async (fixture: TestAccountFixture, connectionId: string) =>
    connectionSchema.parse(await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/config`)).json());

  const reasonOf = async (response: Response): Promise<unknown> =>
    ((await response.json()) as { details?: { reason?: unknown } }).details?.reason;

  const breakIt = (fixture: TestAccountFixture, connectionId: string) =>
    api.app.get(ConnectionLifecycleService).markNeedsReconnect(fixture.scope, connectionId, "a read could not log in", false);

  /** Two Manifest rows for the Connection — what a read would have landed — so a repair can be seen to leave them. */
  const landFiles = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    for (const name of ["public.orders.csv", "public.orders.md"]) {
      await schema.query(
        `insert into manifest_files (id, vault_id, connection_id, path, content_hash, size_bytes, kind, source_type, source_object_id)
         values ($1, $2, $3, $4, $5, 10, $6, 'postgres', 'public.orders')`,
        [newUuidV7(), fixture.scope.vaultId, connectionId, `postgres/${connectionId}/${name}`, `sha256-${name}`, name.endsWith(".csv") ? "rows" : "summary"],
      );
    }
  };
  const manifestRows = async (fixture: TestAccountFixture) =>
    (
      await schema.query<{ id: string; path: string; updated_at: string }>(
        "select id, path, updated_at from manifest_files where vault_id = $1 order by path",
        [fixture.scope.vaultId],
      )
    ).rows;

  it("brings a Connection whose password was rotated back to active with the new password, moving no file", async () => {
    const fixture = await enrol();
    const login = await ownRole();
    const connectionId = await connectAs(fixture, login);
    const named = await viewOf(fixture, connectionId);
    await landFiles(fixture, connectionId);
    const before = await manifestRows(fixture);

    const rotated = await rotate(login.user);
    await breakIt(fixture, connectionId);
    expect((await viewOf(fixture, connectionId)).state).toBe("needs_reconnect");

    const { result, logs } = await logsDuring(async () => {
      const response = await edit(fixture, connectionId, { password: rotated });
      return { status: response.status, body: await response.text() };
    });

    expect(result.status, result.body).toBe(200);
    expect(editDatabaseResponseSchema.parse(JSON.parse(result.body))).toEqual({ connection_id: connectionId });
    const after = await viewOf(fixture, connectionId);
    expect(after).toMatchObject({
      state: "active",
      provider_account_id: named.provider_account_id,
      config: named.config,
    });
    expect(await manifestRows(fixture)).toEqual(before);
    expect(logs).not.toContain(rotated);
    expect(logs).not.toContain(rotated.slice(-12));
  });

  it("answers an empty edit on needs_reconnect with what is wrong, and changes nothing", async () => {
    const fixture = await enrol();
    const login = await ownRole();
    const connectionId = await connectAs(fixture, login);
    await rotate(login.user);
    await breakIt(fixture, connectionId);
    const broken = await viewOf(fixture, connectionId);

    // Saving is the diagnosis (§12.5): the stored password is the old one, and the probe says so.
    const response = await edit(fixture, connectionId, {});
    expect(response.status).toBe(409);
    expect(await reasonOf(response)).toBe("login_rejected");
    expect(await viewOf(fixture, connectionId)).toEqual(broken);

    // Another cause, the same diagnosis: the role may no longer connect.
    await customer.admin(`REVOKE CONNECT ON DATABASE ${escapeIdentifier(customer.database)} FROM ${escapeIdentifier(login.user)}`);
    await customer.admin(`ALTER ROLE ${escapeIdentifier(login.user)} PASSWORD ${escapeLiteral(login.password)}`);
    const refused = await edit(fixture, connectionId, {});
    expect(await reasonOf(refused)).toBe("database_not_allowed");
    expect(await viewOf(fixture, connectionId)).toEqual(broken);
  });

  it("brings a Connection back with an empty edit once nothing is wrong, keeping the stored password", async () => {
    const fixture = await enrol();
    const login = await ownRole();
    const connectionId = await connectAs(fixture, login);
    await breakIt(fixture, connectionId);

    const response = await edit(fixture, connectionId, {});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({ connection_id: connectionId });
    expect((await viewOf(fixture, connectionId)).state).toBe("active");

    // And on `active`, the quiet form's check: the stored password still logs in, so nothing moves.
    const again = await edit(fixture, connectionId, {});
    expect(again.status).toBe(200);
    expect((await viewOf(fixture, connectionId)).state).toBe("active");
  });

  it("replaces the whole TLS block: the stored CA does not survive a mode that leaves it out", async () => {
    const fixture = await enrol();
    const connectionId = await connectAs(fixture, await ownRole());

    // *Encrypt only*, no CA: accepted, and the CA is gone from the stored document…
    expect((await edit(fixture, connectionId, { tls: { mode: "encrypt" } })).status).toBe(200);
    // …so verifying again without pasting it is judged against Node's store alone, and refused.
    const unverified = await edit(fixture, connectionId, { tls: { mode: "verify-full" } });
    expect(await reasonOf(unverified)).toBe("tls_untrusted");
    // Chain-only verification also uses Node's store when the CA is omitted.
    const chainOnly = await edit(fixture, connectionId, { tls: { mode: "verify-ca" } });
    expect(await reasonOf(chainOnly)).toBe("tls_untrusted");
    // The CA pasted again: verified, and stored.
    expect((await edit(fixture, connectionId, { tls: { mode: "verify-full", ca: customer.ca } })).status).toBe(200);
    expect((await edit(fixture, connectionId, {})).status).toBe(200);
  });

  it("refuses what the edit cannot do, before any socket and with nothing written", async () => {
    const fixture = await enrol();
    const connectionId = await connectAs(fixture, await ownRole());
    const before = await viewOf(fixture, connectionId);

    for (const [body, path] of [
      // A bastion's fields, on a Connection that has none.
      [{ ssh_user: "moat8" }, ["ssh_user"]],
      [{ ssh_host_key: `SHA256:${"A".repeat(43)}` }, ["ssh_host_key"]],
      // §5.1's pairs over the merged document.
      [{ tls: { mode: "off" } }, ["tls", "mode"]],
      [{ tls: { mode: "encrypt", ca: customer.ca } }, ["tls", "ca"]],
      [{ tls: { mode: "verify-full", ca: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n" } }, ["tls", "ca"]],
    ] as const) {
      const response = await edit(fixture, connectionId, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await response.json(), JSON.stringify(body)).toMatchObject({ error: "validation_failed", details: { issues: [{ path }] } });
    }
    // The route is the Connection's identity: a field the edit does not name is refused, never ignored.
    for (const body of [{ host: "198.51.100.7" }, { password: "p".repeat(1025) }, { password: "" }]) {
      const response = await edit(fixture, connectionId, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(await viewOf(fixture, connectionId)).toEqual(before);
  });

  it("refuses a Connection being set up or disconnected invalid_transition, and another path's Source wrong_connect_path", async () => {
    const fixture = await enrol();
    const connectionId = await connectAs(fixture, await ownRole());

    const disconnected = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`);
    expect(disconnected.status).toBe(200);
    const ended = await edit(fixture, connectionId, { password: "a new one" });
    expect(ended.status).toBe(409);
    expect(await reasonOf(ended)).toBe("invalid_transition");

    const lifecycle = api.app.get(ConnectionLifecycleService);
    const settingUp = await lifecycle.beginConnect(fixture.scope, { sourceType: "postgres", typedName: "PostgreSQL", config: {} });
    const unfinished = await edit(fixture, settingUp.id, {});
    expect(unfinished.status).toBe(409);
    expect(await reasonOf(unfinished)).toBe("invalid_transition");

    const slack = await lifecycle.beginConnect(fixture.scope, { sourceType: "slack", typedName: "Slack", config: {} });
    const elsewhere = await edit(fixture, slack.id, {});
    expect(elsewhere.status).toBe(409);
    expect(await elsewhere.json()).toMatchObject({ details: { reason: "wrong_connect_path", connect_via: "pasted_token" } });

    // Another Vault's Connection is a Connection that does not exist.
    const stranger = await enrol();
    expect((await edit(stranger, connectionId, {})).status).toBe(404);
  });

  it("takes a provider-sized CA bundle on the edit path too, where every other route keeps 100 kB", async () => {
    const fixture = await enrol();
    const connectionId = await connectAs(fixture, await ownRole());
    const commonName = new X509Certificate(customer.ca).subject.replace(/^CN=/, "");
    const bundle = syntheticProviderBundle([{ certificate: customer.ca, commonName }]).pem;
    expect(bundle.length).toBeGreaterThan(150_000);

    const response = await edit(fixture, connectionId, { tls: { mode: "verify-full", ca: bundle } });
    expect(response.status, await response.clone().text()).toBe(200);
  });

  it("counts its probe against the create's window: past it, 429 with retry_after_seconds", async () => {
    const fixture = await enrol();
    const connectionId = await connectAs(fixture, await ownRole());

    for (let probe = 2; probe <= PROBES_PER_WINDOW; probe++) {
      expect((await edit(fixture, connectionId, {})).status, `probe ${probe}`).toBe(200);
    }
    const limited = await edit(fixture, connectionId, {});
    expect(limited.status).toBe(429);
    const body = (await limited.json()) as { error: string; details: unknown };
    expect(body.error).toBe("rate_limited");
    expect(rateLimitedDetailsSchema.parse(body.details).retry_after_seconds).toBeGreaterThan(0);
    // A field error costs no place in the window, and is still answered.
    expect((await edit(fixture, connectionId, { ssh_user: "moat8" })).status).toBe(400);
  });

  it("serves §12.5's repair note on the catalog row — the one sentence the page is given for reconnect needed", async () => {
    const fixture = await enrol();
    const catalog = catalogResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/catalog")).json());
    expect(catalog.sources.find((source) => source.source_type === "postgres")?.repair_note).toBe(
      "Moat8 can no longer get into this database. Save to see why, or enter a new password.",
    );
  });

  it("serves nothing about the stored login back, on any route that shows the Connection", async () => {
    const fixture = await enrol();
    const login = await ownRole();
    const connectionId = await connectAs(fixture, login);
    const rotated = await rotate(login.user);
    expect((await edit(fixture, connectionId, { password: rotated, tls: { mode: "verify-full", ca: customer.ca } })).status).toBe(200);

    // A line from the middle of the CA's base64, which nothing but the pasted certificate could hold.
    const caLine = customer.ca.split("\n").find((line, index) => index > 2 && line.length >= 60);
    expect(caLine).toBeDefined();
    for (const path of [
      "/api/dashboard/catalog",
      "/api/dashboard/connections",
      `/api/dashboard/connections/${connectionId}`,
      `/api/dashboard/connections/${connectionId}/config`,
      "/api/dashboard/account",
    ]) {
      const response = await asBrowser(fixture, "GET", path);
      expect(response.status, path).toBe(200);
      const text = await response.text();
      for (const secret of [login.password, rotated, rotated.slice(-12), caLine!, "BEGIN CERTIFICATE"]) {
        expect(text, `${path} must not serve ${secret}`).not.toContain(secret);
      }
      expect(text, path).not.toMatch(/"(password|tls|ca|ssl|sslmode)"\s*:/);
    }
  });
});
