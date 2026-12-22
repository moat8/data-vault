import {
  catalogResponseSchema,
  dashboardAccountResponseSchema,
  dashboardConnectionDetailResponseSchema,
  dashboardConnectionsResponseSchema,
  dashboardDevicesResponseSchema,
} from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { APOLLO_SOURCE_TYPE } from "../../src/modules/ingestion/sources/apollo/apollo.js";
import { DOCUMENT360_SOURCE_TYPE } from "../../src/modules/ingestion/sources/document360/document360.js";
import { FATHOM_SOURCE_TYPE } from "../../src/modules/ingestion/sources/fathom/config.js";
import { TLDV_SOURCE_TYPE } from "../../src/modules/ingestion/sources/tldv/config.js";
import { READ_PROGRESS, type ReadProgressStore } from "../../src/modules/ingestion/read-progress.js";
import { ManifestFilesRepository } from "../../src/modules/vault/manifest-files.repository.js";
import { CONNECTION_READ_JOB, connectionReadJobId } from "../../src/modules/vault/refresh-jobs.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { anObject } from "../support/enumeration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { withRefreshQueue } from "../support/queue.js";
import { aTestPlugin } from "../support/source-plugin.js";
import {
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  type TestApi,
  bootApi,
  getAsBrowser,
  postAsBrowser,
} from "../support/sign-in.js";

/**
 * **The Dashboard API's four reads, over real HTTP**.
 *
 * Three claims this file exists to make, and each of them can only be made here rather than in a
 * unit test:
 *
 * 1. **The responses are what `@moat8/contract` says they are.** A handler returns camelCase and
 *    `CamelCaseToSnakeCaseInterceptor` produces the `snake_case` wire, so a handler is
 *    never *typed* as a wire schema — the only honest place to assert the agreement is a parse of a
 *    real HTTP body, which is what every read below does.
 * 2. **A read writes nothing**. `no-state-changing-get.test.ts` proves it by walking the
 *    call graph; this proves it by taking the whole `vaults` row before and after and comparing.
 *    Above all `last_pulse_at` must not move: an open dashboard tab is not a demand signal and must
 *    never keep a Vault warm.
 * 3. **Another Vault's id is a `404` by the same code path an unknown id is**, asserted byte for byte rather than by status alone.
 */

interface VaultRow {
  readonly manifest_version: string;
  readonly last_pulse_at: Date | null;
  readonly updated_at: Date;
}

describeIntegration("the dashboard's reads", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  }, 60_000);

  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  const enrol = (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: nonce, email: `${nonce}@example.com` } });
  };

  /** Warms the Vault the way a Device does — the real route, not an `update`. */
  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
  };

  const vaultRow = async (vaultId: string): Promise<VaultRow> => {
    const { rows } = await schema.query<VaultRow>("select * from vaults where id = $1", [vaultId]);
    const row = rows[0];
    if (!row) throw new Error(`no vault ${vaultId}`);
    return row;
  };

  const aFile = async (fixture: TestAccountFixture, connectionId: string, name: string): Promise<void> => {
    await new ManifestFilesRepository(schema.db).upsertByIdentity(
      fixture.scope,
      connectionId,
      anObject({ sourceObjectId: name, path: `notes/${name}.md` }),
    );
  };

  const connections = (fixture: TestAccountFixture): Promise<Response> =>
    getAsBrowser(api, "/api/dashboard/connections", fixture.browser);

  /** The parsed `/` screen. Parsing *is* the assertion — an unexpected shape throws here. */
  const connectionsScreen = async (fixture: TestAccountFixture) => {
    const response = await connections(fixture);
    expect(response.status).toBe(200);
    return dashboardConnectionsResponseSchema.parse(await response.json());
  };

  // ── The Sources screen ─────────────────────────────────────────────────────────────────────────

  describe("GET /api/dashboard/connections", () => {
    it("answers the whole screen in one call, in the shape the contract declares", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope, { accountLabel: "local samples" });
      await aFile(fixture, connectionId, "one");
      await aFile(fixture, connectionId, "two");
      await pulse(fixture);

      const screen = await connectionsScreen(fixture);

      expect(screen.connections).toHaveLength(1);
      expect(screen.connections[0]).toMatchObject({
        id: connectionId,
        source_type: "fixture",
        // `fixture` is registered under no plugin in this boot, so its catalog key names it.
        source_name: "fixture",
        account_label: "local samples",
        via_bastion: false,
        state: "active",
        last_read_at: null,
        last_read_failed_at: null,
        file_count: 2,
      });
      // Served rather than hardcoded in the SPA, from the same number the Device API's
      // `pulse_interval_seconds` comes from, so a fleet and a dashboard slow down together.
      expect(screen.vault.poll_interval_seconds).toBe(45);
    });

    it("says nobody is collecting before any Device has pulsed [spec §1.3 variant 2, §2.3]", async () => {
      const fixture = await enrol();
      await aConnection(schema, fixture.scope);

      // The fixture's Device exists — it redeemed a code — but has never run. Cold, and neutral.
      expect((await connectionsScreen(fixture)).vault.line).toEqual({ kind: "cold" });
    });

    it("ranks needs_reconnect above cold, on real rows", async () => {
      const fixture = await enrol();
      // The line names the *type*, not the account  — the registry's
      // own name for `jira`, "Jira". The other Connection is a different type, so it is unambiguous.
      const broken = await aConnection(schema, fixture.scope, { sourceType: "jira", state: "needs_reconnect" });
      await aConnection(schema, fixture.scope);
      // Deliberately *not* pulsed: cold's own trigger is present and must lose.

      const screen = await connectionsScreen(fixture);

      expect(screen.vault.line).toEqual({
        kind: "needs_reconnect",
        connection_count: 2,
        needs_reconnect_count: 1,
        source_name: "Jira",
      });
      expect(screen.connections.map((row) => row.id)).toContain(broken);
    });

    it("suppresses the type on the line when a second Connection of it exists", async () => {
      const fixture = await enrol();
      const broken = await aConnection(schema, fixture.scope, { sourceType: "jira", state: "needs_reconnect" });
      // A second `jira` Connection, not itself needing reconnecting: the bare type would not say
      // which one, so the honest sentence is the no-name variant, not a guess.
      await aConnection(schema, fixture.scope, { sourceType: "jira" });

      const screen = await connectionsScreen(fixture);

      expect(screen.vault.line).toEqual({
        kind: "needs_reconnect",
        connection_count: 2,
        needs_reconnect_count: 1,
        source_name: null,
      });
      expect(screen.connections.map((row) => row.id)).toContain(broken);
    });

    it("ranks a failed read above the quiet line once a Device is running", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope);
      await aConnection(schema, fixture.scope);
      await schema.query(
        "update connections set last_read_at = now() - interval '10 minutes', " +
          "last_read_failed_at = now() - interval '1 minute' where id = $1",
        [connectionId],
      );
      await pulse(fixture);

      const screen = await connectionsScreen(fixture);

      expect(screen.vault.line).toEqual({ kind: "read_failed", connection_count: 2, read_failed_count: 1 });
      // The card and the line are one statement about one moment — the same comparison, once, on the
      // server. Two evaluations in two languages is how they come to disagree.
      const card = screen.connections.find((row) => row.id === connectionId);
      expect(card?.last_read_failed_at).not.toBeNull();
      expect(new Date(card?.last_read_failed_at ?? 0).getTime()).toBeGreaterThan(
        new Date(card?.last_read_at ?? 0).getTime(),
      );
    });

    it("falls through to the quiet line, with no freshness clause", async () => {
      const fixture = await enrol();
      await aConnection(schema, fixture.scope);
      await pulse(fixture);

      const response = await connections(fixture);
      expect(response.status).toBe(200);
      // The raw body, not a parse: the schema strips unknown keys, and the claim is that the field is
      // gone from the wire rather than sent empty.
      const body = (await response.json()) as { vault: { line: unknown } };

      expect(body.vault.line).toEqual({ kind: "all_connected", connection_count: 1 });
    });

    it("gives a disconnected Connection no card, and does not count it [spec §1.1]", async () => {
      const fixture = await enrol();
      await aConnection(schema, fixture.scope, { state: "active" });
      await aConnection(schema, fixture.scope, { state: "disconnected", accountLabel: "gone" });
      await pulse(fixture);

      const screen = await connectionsScreen(fixture);

      expect(screen.connections).toHaveLength(1);
      expect(screen.connections.map((row) => row.account_label)).not.toContain("gone");
      expect(screen.vault.line).toMatchObject({ connection_count: 1 });
    });

    it("gives a connecting Connection no card either, and does not count it", async () => {
      // The row is the server's while the person is on the provider's page; the only one who ever
      // saw its card had left, and to them it looked connected.
      const fixture = await enrol();
      await aConnection(schema, fixture.scope, { state: "active" });
      await aConnection(schema, fixture.scope, { sourceType: "fathom", state: "connecting", accountLabel: "Team calls" });
      await pulse(fixture);

      const screen = await connectionsScreen(fixture);

      expect(screen.connections).toHaveLength(1);
      expect(screen.connections.map((row) => row.account_label)).not.toContain("Team calls");
      expect(screen.vault.line).toMatchObject({ connection_count: 1 });
    });

    it("shows another Vault nothing of this one", async () => {
      const mine = await enrol();
      const theirs = await enrol();
      await aConnection(schema, mine.scope, { accountLabel: "mine" });

      const screen = await connectionsScreen(theirs);

      expect(screen.connections).toEqual([]);
    });
  });

  // ── One Connection ─────────────────────────────────────────────────────────────────────────────

  // ── Is a read running, per Connection ─────────────────────────────────────────────────────────

  /**
   * **`reading` is one Connection's fact**. The job is put on the real
   * `refresh` queue through the harness's own handle, exactly as the fan-out names it, and nothing
   * consumes it — so it stays `queued` for as long as the test looks.
   */
  describe("reading, per Connection", () => {
    it("lights the card whose read is in flight and no other, with progress only under its own card", async () => {
      const fixture = await enrol();
      const busy = await aConnection(schema, fixture.scope, { accountLabel: "busy" });
      const idle = await aConnection(schema, fixture.scope, { accountLabel: "idle" });
      await withRefreshQueue(api.queuePrefix, (queue) =>
        queue.add(
          CONNECTION_READ_JOB,
          { kind: "connection-read", vaultId: fixture.scope.vaultId, connectionId: busy, nonce: newUuidV7() },
          { jobId: connectionReadJobId(busy) },
        ),
      );
      // A progress field under **both** Connections: the idle one's is what a finished read leaves
      // behind, and it must not reach a card whose Connection is not being read.
      const progress = api.app.get<ReadProgressStore>(READ_PROGRESS);
      const record = { phase: "fetching" as const, done: 3, of: 10, requests: 4, skipped: 0, movedAt: Date.now() };
      await progress.publish(fixture.scope.vaultId, busy, record);
      await progress.publish(fixture.scope.vaultId, idle, record);

      const cards = new Map((await connectionsScreen(fixture)).connections.map((card) => [card.id, card]));
      expect(cards.get(busy)).toMatchObject({ reading: true, read_progress: { phase: "fetching", done: 3, of: 10 } });
      expect(cards.get(idle)).toMatchObject({ reading: false, read_progress: null });

      // The detail screen answers by the same method, for its one id.
      const detailOf = async (connectionId: string) => {
        const response = await getAsBrowser(api, `/api/dashboard/connections/${connectionId}`, fixture.browser);
        expect(response.status).toBe(200);
        return dashboardConnectionDetailResponseSchema.parse(await response.json()).connection;
      };
      expect(await detailOf(busy)).toMatchObject({ reading: true, read_progress: { done: 3 } });
      expect(await detailOf(idle)).toMatchObject({ reading: false, read_progress: null });
    });
  });

  describe("GET /api/dashboard/connections/:id", () => {
    it("answers one Connection, and leaves the config schema out rather than stubbing it", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope, { accountLabel: "local samples" });
      await aFile(fixture, connectionId, "only");

      const response = await getAsBrowser(api, `/api/dashboard/connections/${connectionId}`, fixture.browser);
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;

      expect(dashboardConnectionDetailResponseSchema.parse(body).connection).toMatchObject({
        id: connectionId,
        account_label: "local samples",
        file_count: 1,
      });
      // Which
      // lands with the catalog in pass 2. and a `null` would promise the shape is known and empty.
      expect(Object.keys(body)).toEqual(["connection"]);
      expect("config_schema" in body).toBe(false);
    });

    it("refuses another Vault's id, an unknown one, a malformed one, a disconnected one and a connecting one alike", async () => {
      const victim = await enrol();
      const attacker = await enrol();
      const theirs = await aConnection(schema, victim.scope);
      const mineButGone = await aConnection(schema, attacker.scope, { state: "disconnected" });
      const mineButUnfinished = await aConnection(schema, attacker.scope, { state: "connecting" });

      const crossTenant = await getAsBrowser(api, `/api/dashboard/connections/${theirs}`, attacker.browser);
      const unknown = await getAsBrowser(api, `/api/dashboard/connections/${newUuidV7()}`, attacker.browser);
      const malformed = await getAsBrowser(api, "/api/dashboard/connections/not-a-uuid", attacker.browser);
      const disconnected = await getAsBrowser(api, `/api/dashboard/connections/${mineButGone}`, attacker.browser);
      const connecting = await getAsBrowser(api, `/api/dashboard/connections/${mineButUnfinished}`, attacker.browser);

      for (const response of [crossTenant, unknown, malformed, disconnected, connecting]) {
        expect(response.status).toBe(404);
      }
      // Byte for byte: a Connection that exists in another Vault must be indistinguishable from one
      // that never existed, or the route is an oracle for somebody else's rows.
      const expected = await unknown.json();
      expect(await crossTenant.json()).toEqual(expected);
      // A malformed id is a 404 rather than the 500 an unchecked uuid cast would produce, and a
      // disconnected Connection is one too: it has no card, so it has no screen.
      expect(await malformed.json()).toEqual(expected);
      expect(await disconnected.json()).toEqual(expected);
      // And so is a `connecting` one.
      expect(await connecting.json()).toEqual(expected);
    });
  });

  // ── An account that means nothing to a person  ──────────

  describe("a Source declaring its account unreadable", () => {
    /**
     * A test plugin rather than Fathom: the claim is about the display slot's
     * `accountReadable: false`, and any Source declaring it gets the same treatment — so it is proved
     * on a plugin whose Connections a test can seed without Fathom's OAuth. Its account is a bare
     * number, the way Fathom's user id is.
     */
    const UNREADABLE = "unreadable-account";

    beforeAll(() => {
      api.app.get(SourceRegistry).register(
        aTestPlugin({
          sourceType: UNREADABLE,
          display: { name: "Numbered", blurb: "Its account is a number.", accountReadable: false },
        }),
      );
    });

    it("never serves an unreadable account, and serves the label it holds instead [connector-identity spec §1]", async () => {
      const fixture = await enrol();
      const numbered = await aConnection(schema, fixture.scope, {
        sourceType: UNREADABLE,
        accountLabel: "Numbered 1",
        providerAccountId: "3000000",
      });
      const unnamed = await aConnection(schema, fixture.scope, {
        sourceType: UNREADABLE,
        accountLabel: null,
        providerAccountId: "3000001",
      });

      const cards = (await connectionsScreen(fixture)).connections;
      expect(cards.find((card) => card.id === numbered)).toMatchObject({ source_name: "Numbered", account_label: "Numbered 1" });
      // A Source that names no account and was asked for no name: nothing to say, and no key instead.
      expect(cards.find((card) => card.id === unnamed)).toMatchObject({ source_name: "Numbered", account_label: null });

      const detail = await getAsBrowser(api, `/api/dashboard/connections/${unnamed}`, fixture.browser);
      expect(dashboardConnectionDetailResponseSchema.parse(await detail.json()).connection.account_label).toBeNull();

      // Still stored: guards, budget keys and paths read it. Only a person is not shown it.
      const { rows } = await schema.query<{ provider_account_id: string }>(
        "select provider_account_id from connections where id = $1",
        [unnamed],
      );
      expect(rows[0]?.provider_account_id).toBe("3000001");
    });

    it("⚠ says account_nameless: true on Fathom, tl;dv, document360 and apollo only, and the inversion is gone", async () => {
      // The
      // Sources a provider names. and none for Fathom or tl;dv, the two that cannot name themselves.
      // The catalog now serves the declaration the form actually needs, and this is exactly backwards
      // from what `account_readable` would have said about the same two rows. Document360 joins them
      // for its own reason — no call at the provider names the account either.
      const fixture = await enrol();

      const response = await getAsBrowser(api, "/api/dashboard/catalog", fixture.browser);
      expect(response.status).toBe(200);
      const { sources } = catalogResponseSchema.parse(await response.json());

      const nameless = [FATHOM_SOURCE_TYPE, TLDV_SOURCE_TYPE, DOCUMENT360_SOURCE_TYPE, APOLLO_SOURCE_TYPE];
      for (const sourceType of nameless) {
        expect(sources.find((row) => row.source_type === sourceType)?.account_nameless, sourceType).toBe(true);
      }
      const others = sources.filter((row) => !nameless.includes(row.source_type));
      expect(others.length).toBeGreaterThan(0);
      expect(others.some((row) => row.account_nameless), "a Source asked for a name it never needed").toBe(false);
    });
  });

  // ── What a Connection is called  ──────────────────

  describe("the type, then the account", () => {
    it("parses a Connection of every registered type, named by its plugin, on the card and its page", async () => {
      const fixture = await enrol();
      const plugins = api.app.get(SourceRegistry).list();
      expect(plugins.length).toBeGreaterThan(0);
      const ids = new Map<string, string>();
      for (const plugin of plugins) {
        ids.set(
          await aConnection(schema, fixture.scope, {
            sourceType: plugin.sourceType,
            accountLabel: null,
            providerAccountId: `acct-${plugin.sourceType}`,
          }),
          plugin.display.name,
        );
      }

      const cards = (await connectionsScreen(fixture)).connections;
      expect(cards).toHaveLength(plugins.length);
      for (const card of cards) {
        expect(card.source_name).toBe(ids.get(card.id));
        const detail = await getAsBrowser(api, `/api/dashboard/connections/${card.id}`, fixture.browser);
        expect(dashboardConnectionDetailResponseSchema.parse(await detail.json()).connection).toMatchObject({
          source_name: card.source_name,
          account_label: card.account_label,
        });
      }
    });

    it("answers the mailbox for Gmail through the readable branch, and the workspace for Slack through the column", async () => {
      const fixture = await enrol();
      const gmail = await aConnection(schema, fixture.scope, {
        sourceType: "gmail",
        accountLabel: null,
        providerAccountId: "books@acme.test",
      });
      const slack = await aConnection(schema, fixture.scope, {
        sourceType: "slack",
        accountLabel: "Northwind Labs",
        providerAccountId: "T024BE7LD",
      });
      // A Slack row from before anybody named it: the team id is still no account identity.
      const oldSlack = await aConnection(schema, fixture.scope, {
        sourceType: "slack",
        accountLabel: null,
        providerAccountId: "T0OLDTEAM",
      });

      const cards = (await connectionsScreen(fixture)).connections;
      const card = (id: string) => cards.find((each) => each.id === id);
      expect(card(gmail)).toMatchObject({ source_name: "Gmail", account_label: "books@acme.test" });
      expect(card(slack)).toMatchObject({ source_name: "Slack", account_label: "Northwind Labs" });
      expect(card(oldSlack)).toMatchObject({ source_name: "Slack", account_label: null });
    });

    it("⚠ fails closed on a source type this build does not register: no machine key through the miss", async () => {
      const fixture = await enrol();
      const unknown = await aConnection(schema, fixture.scope, {
        sourceType: "retired-source",
        accountLabel: null,
        providerAccountId: "U-MACHINE-KEY",
      });

      const card = (await connectionsScreen(fixture)).connections.find((each) => each.id === unknown);
      expect(card).toMatchObject({ source_name: "retired-source", account_label: null, via_bastion: false });
      expect(JSON.stringify(card)).not.toContain("U-MACHINE-KEY");
    });

    it("sends via_bastion for a tunnelled database login and for nothing else", async () => {
      const fixture = await enrol();
      const tunnelled = await aConnection(schema, fixture.scope, {
        sourceType: "postgres",
        accountLabel: "shop @ localhost",
        providerAccountId: "ssh://bastion.example.test:22/localhost:5432/shop",
      });
      const direct = await aConnection(schema, fixture.scope, {
        sourceType: "postgres",
        accountLabel: "shop @ db.example.test",
        providerAccountId: "db.example.test:5432/shop",
      });
      // Not a database login, whatever its account happens to look like.
      const lookalike = await aConnection(schema, fixture.scope, {
        sourceType: "slack",
        providerAccountId: "ssh://not-a-route",
      });

      const cards = (await connectionsScreen(fixture)).connections;
      const bastion = (id: string) => cards.find((each) => each.id === id)?.via_bastion;
      expect(bastion(tunnelled)).toBe(true);
      expect(bastion(direct)).toBe(false);
      expect(bastion(lookalike)).toBe(false);
      expect(cards.find((each) => each.id === tunnelled)).toMatchObject({ source_name: "PostgreSQL", account_label: "shop @ localhost" });
    });

    it("carries account_identity and display_name on no response", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope, { sourceType: "gmail", providerAccountId: "books@acme.test" });

      for (const path of [
        "/api/dashboard/connections",
        `/api/dashboard/connections/${connectionId}`,
        `/api/dashboard/connections/${connectionId}/config`,
        "/api/dashboard/account",
      ]) {
        const text = await (await getAsBrowser(api, path, fixture.browser)).text();
        expect(text, path).not.toContain("account_identity");
        expect(text, path).not.toContain("display_name");
      }
    });
  });

  // ── A Source that cannot be repaired  ────────────────────

  describe("a Source declaring that a dead credential cannot be replaced", () => {
    /**
     * A test plugin, for the same reason the one above is: the claim is about the display slot's
     * `repairable: false`, and any Source declaring it gets the same catalog row — so it is proved
     * without a Source whose provider has to be faked. tl;dv is the first shipped Source to declare
     * it, and it is excluded from the *"every other one"* half below for exactly that reason.
     */
    const UNREPAIRABLE = "unrepairable-source";

    beforeAll(() => {
      api.app.get(SourceRegistry).register(
        aTestPlugin({
          sourceType: UNREPAIRABLE,
          display: { name: "Fingerprinted", blurb: "Its account is a fingerprint of its key.", repairable: false },
        }),
      );
    });

    it("says repairable: false on its catalog row, and true on every Source that says nothing", async () => {
      const fixture = await enrol();

      const response = await getAsBrowser(api, "/api/dashboard/catalog", fixture.browser);
      expect(response.status).toBe(200);
      const { sources } = catalogResponseSchema.parse(await response.json());

      // ⚠ And tl;dv, the shipped Source this was built for: with a fingerprint for an account, a
      // repair could only succeed with the very key that died.
      // ServiceNow has no dependable account/principal proof for safe credential repair.
      const unrepairable = [UNREPAIRABLE, TLDV_SOURCE_TYPE, "servicenow"];
      for (const sourceType of unrepairable) {
        expect(sources.find((row) => row.source_type === sourceType)?.repairable, sourceType).toBe(false);
      }
      // Every remaining catalog row keeps the default repairable contract.
      const others = sources.filter((row) => !unrepairable.includes(row.source_type));
      expect(others.length).toBeGreaterThan(0);
      expect(others.every((row) => row.repairable)).toBe(true);
    });
  });

  // ── Devices ────────────────────────────────────────────────────────────────────────────────────

  describe("GET /api/dashboard/devices", () => {
    it("answers devices and the codes waiting to be used, in the contract's shape", async () => {
      const fixture = await enrol();
      const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
      expect(minted.status).toBe(201);

      const response = await getAsBrowser(api, "/api/dashboard/devices", fixture.browser);
      expect(response.status).toBe(200);
      const screen = dashboardDevicesResponseSchema.parse(await response.json());

      expect(screen.devices).toHaveLength(1);
      expect(screen.devices[0]).toMatchObject({ id: fixture.deviceId, name: "fixture device", revoked_at: null });
      // The redeemed code the fixture's own enrollment spent is not pending; the fresh one is.
      expect(screen.setup_codes).toHaveLength(1);
      expect(screen.setup_codes[0]?.sources).toBe("all");
      // Computed by the server from the same `now` the listing was filtered by — a countdown
      // subtracted in the browser would run on the one clock nobody validated.
      expect(screen.setup_codes[0]?.expires_in_seconds).toBeGreaterThan(23 * 60 * 60);
      expect(screen.setup_codes[0]?.expires_in_seconds).toBeLessThanOrEqual(24 * 60 * 60);
    });

    it("keeps a revoked Device in the list, because the row is the record that it existed [spec §9]", async () => {
      const fixture = await enrol();
      expect(
        (await postAsBrowser(api, `/api/dashboard/devices/${fixture.deviceId}/revoke`, fixture.browser)).status,
      ).toBe(200);

      const response = await getAsBrowser(api, "/api/dashboard/devices", fixture.browser);
      const screen = dashboardDevicesResponseSchema.parse(await response.json());

      expect(screen.devices).toHaveLength(1);
      // A timestamp rather than a boolean, so the screen can say *when*; the boolean is one
      // `!== null` away and the other direction is not recoverable.
      expect(screen.devices[0]?.revoked_at).not.toBeNull();
    });

    it("never carries a token hash or a code hash, whatever else it carries", async () => {
      const fixture = await enrol();
      await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
      const { rows } = await schema.query<{ token_sha256: string }>("select token_sha256 from devices");
      const { rows: codeRows } = await schema.query<{ code_sha256: string }>("select code_sha256 from setup_codes");

      const body = await (await getAsBrowser(api, "/api/dashboard/devices", fixture.browser)).text();

      // The projections in `DevicesRepository.list` and `SetupCodesRepository.listPending` name their
      // columns by hand precisely so there is no object in the path that ever held these.
      for (const hash of [...rows.map((row) => row.token_sha256), ...codeRows.map((row) => row.code_sha256)]) {
        expect(body).not.toContain(hash);
      }
    });

    /**
     * **When a Device last said files were on its disk**  — what lets
     * `/start` stop saying *You are set up* at enrollment. A time on our clock and never a count; a
     * pass that found nothing to write does not set it; another Vault's reports do not reach it.
     */
    it("says when a Device last confirmed files on its disk, and null until it has", async () => {
      const fixture = await enrol();
      const theirs = await enrol();
      const report = (written: number, present: number, version: string) => ({
        manifest_version: null,
        last_sync: {
          manifest_version: version,
          listed: written + present,
          written,
          present,
          missing: 0,
          failed: 0,
          too_large: 0,
          finished_at: new Date().toISOString(),
        },
      });
      const confirmedAt = async (who: TestAccountFixture) => {
        const screen = dashboardDevicesResponseSchema.parse(
          await (await getAsBrowser(api, "/api/dashboard/devices", who.browser)).json(),
        );
        return screen.devices.find((device) => device.id === who.deviceId)?.files_confirmed_at;
      };

      // Linked, never run: the moment the old finish said *You are set up*.
      expect(await confirmedAt(fixture)).toBeNull();

      // A pass over an empty Manifest wrote nothing and found nothing. Still not set up.
      expect((await fixture.client.post("/api/device/pulse", report(0, 0, "1"))).status).toBe(200);
      expect(await confirmedAt(fixture)).toBeNull();

      const before = Date.now();
      expect((await fixture.client.post("/api/device/pulse", report(3, 0, "2"))).status).toBe(200);
      const first = await confirmedAt(fixture);
      expect(first).not.toBeNull();
      expect(new Date(first ?? 0).getTime()).toBeGreaterThanOrEqual(before - 1_000);

      // Files already there count as much as files just written: the newest such report wins.
      expect((await fixture.client.post("/api/device/pulse", report(0, 3, "3"))).status).toBe(200);
      expect(new Date((await confirmedAt(fixture)) ?? 0).getTime()).toBeGreaterThanOrEqual(new Date(first ?? 0).getTime());

      // The field carries a time and nothing of the report itself.
      const body = await (await getAsBrowser(api, "/api/dashboard/devices", fixture.browser)).text();
      expect(body).not.toMatch(/"(written|present|listed|missing|server_listed|server_total)"/);

      // One Vault's reports are not another's.
      expect(await confirmedAt(theirs)).toBeNull();
    });

    it("shows another Vault none of this one's devices", async () => {
      const mine = await enrol();
      const theirs = await enrol();

      const screen = dashboardDevicesResponseSchema.parse(
        await (await getAsBrowser(api, "/api/dashboard/devices", theirs.browser)).json(),
      );

      expect(screen.devices.map((device) => device.id)).not.toContain(mine.deviceId);
      expect(screen.devices).toHaveLength(1);
    });
  });

  // ── Settings ───────────────────────────────────────────────────────────────────────────────

  describe("GET /api/dashboard/account", () => {
    it("serves the email, when the Account was created and its analytics objection, and nothing else", async () => {
      const fixture = await enrol();
      await aConnection(schema, fixture.scope, { accountLabel: "local samples" });

      const response = await getAsBrowser(api, "/api/dashboard/account", fixture.browser);
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      const account = dashboardAccountResponseSchema.parse(body);

      expect(Object.keys(body).sort()).toEqual(["analytics_objected_at", "connected_since", "email", "plan_choice_completed_at"]);
      expect(account.email).toContain("@example.com");
      expect(new Date(account.connected_since).getTime()).toBeLessThanOrEqual(Date.now());
      expect(account.analytics_objected_at).toBeNull();
    });
  });

  // ── The invariant with a test  ───────────────────────────────────────────────────

  describe("a read writes nothing", () => {
    it("does not move last_pulse_at, or anything else on the Vault row", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope);
      await aFile(fixture, connectionId, "one");
      await pulse(fixture);
      const before = await vaultRow(fixture.scope.vaultId);

      // Every read, several times over, the way a polling tab would.
      for (let round = 0; round < 3; round += 1) {
        for (const path of [
          "/api/dashboard/connections",
          `/api/dashboard/connections/${connectionId}`,
          "/api/dashboard/devices",
          "/api/dashboard/account",
        ]) {
          expect((await getAsBrowser(api, path, fixture.browser)).status).toBe(200);
        }
      }

      // **An open dashboard is not a demand signal.** If a read stamped `last_pulse_at`, a browser
      // tab left open on a closed laptop would keep the server reading somebody's mailbox.
      expect(await vaultRow(fixture.scope.vaultId)).toEqual(before);
    });

    it("leaves the Connections and Devices it read exactly as it found them", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope);
      await pulse(fixture);

      const snapshot = async () => {
        const { rows: connectionRows } = await schema.query("select * from connections order by created_at");
        const { rows: deviceRows } = await schema.query("select * from devices order by created_at");
        return { connectionRows, deviceRows };
      };
      const before = await snapshot();

      for (const path of ["/api/dashboard/connections", `/api/dashboard/connections/${connectionId}`, "/api/dashboard/devices"]) {
        expect((await getAsBrowser(api, path, fixture.browser)).status).toBe(200);
      }

      // `updated_at` included: a read that touched a row would move it, which is the cheapest
      // possible detector for a write that crept in behind a repository method's name.
      expect(await snapshot()).toEqual(before);
    });
  });

  // ── What may never be on this wire  ───────────────────────────────────────────

  describe("what the surface never says", () => {
    it("carries none of the Source Runtime's eight outcomes, in any read", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope, { state: "needs_reconnect" });
      await schema.query("update connections set last_read_failed_at = now() where id = $1", [connectionId]);

      const bodies = await Promise.all(
        ["/api/dashboard/connections", `/api/dashboard/connections/${connectionId}`, "/api/dashboard/account"].map(
          async (path) => (await getAsBrowser(api, path, fixture.browser)).text(),
        ),
      );

      // `needs_reconnect` is the one member that is also a Connection state with its own word and
      // its own button, so it is on the wire by design; the other seven differ only in what *we* do
      // next, and surfacing that difference is the health readout the map's standing rules call
      // harmful.
      for (const body of bodies) {
        for (const outcome of ["retry", "throttled", "credentialStale", "cursorInvalid", "itemGone", "fatal"]) {
          expect(body, `an outcome name reached the wire: ${outcome}`).not.toContain(outcome);
        }
      }
    });
  });

  // ── Who may knock  ────────────────────────────────────────────────────────────────

  describe("the surface's own door", () => {
    it("refuses a Device's bearer token on every dashboard route", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope);

      for (const path of [
        "/api/dashboard/connections",
        `/api/dashboard/connections/${connectionId}`,
        "/api/dashboard/devices",
        "/api/dashboard/account",
      ]) {
        const response = await fixture.client.get(path);
        // `403`, not `401`: the caller *is* authenticated, and telling it to authenticate again
        // would send a Device round a loop it cannot leave. The two surfaces are separated by who
        // authenticates, and a stolen Device token must not reach an Account's dashboard.
        expect(response.status, `${path} must refuse a device token`).toBe(403);
        expect((await response.json()) as { error: string }).toMatchObject({ error: "forbidden" });
      }
    });

    it("refuses an anonymous caller before any handler runs", async () => {
      for (const path of ["/api/dashboard/connections", "/api/dashboard/devices", "/api/dashboard/account"]) {
        const response = await getAsBrowser(api, path);
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "unauthorized", message: "Authentication required" });
      }
    });
  });
});
