import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardConnectionsResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEEDED_FIXTURE_DISPLAY_NAME, seedFixtureConnection } from "../../src/main.seed.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { ConnectService } from "../../src/modules/connections/connect.service.js";
import { FIXTURE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/fixture-source.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { mintVaultScopeForSeed } from "../../src/platform/db/scope/vault-scope.seed.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, getAsBrowser } from "../support/sign-in.js";

/**
 * **The development seed**.
 *
 * The seed exists because pass 1 ships no route that creates a Connection — connecting is
 * `google-integrations`' half, and that includes the Fixture, which has no provider but still needs
 * that route. `apps/web`'s browser walk depends on it, and the browser walk is not part of
 * `pnpm test`; without this file the seed would be code that only a suite most runs do not execute
 * ever touches.
 *
 * Three claims, and the third is the one that matters when somebody runs the seed twice:
 *
 * 1. what it creates is what the **Sources screen** shows — asserted through the real
 *    `GET /api/dashboard/connections`, parsed by the contract, not by reading the row back;
 * 2. it goes through the state machine, so the Connection is `active` with a bound provider
 *    account rather than a row somebody inserted;
 * 3. it is **idempotent** — a second run finds the first one and adds nothing.
 */
describeIntegration("the development seed", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { FIXTURE_SOURCE_ENABLED: "true" } });
  }, 60_000);

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  const enrol = (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: nonce, email: `${nonce}@example.com` } });
  };

  const seedInto = async (fixture: TestAccountFixture, directory: string) =>
    seedFixtureConnection(
      api.app.get(ConnectionLifecycleService),
      mintVaultScopeForSeed({ vaultId: fixture.scope.vaultId, reason: "seed-test" }),
      { directory },
    );

  it("puts one connected source on the Sources screen, in the shape the contract declares", async () => {
    const fixture = await enrol();
    const directory = await mkdtemp(join(tmpdir(), "moat8-seed-test-"));

    try {
      const seeded = await seedInto(fixture, directory);
      expect(seeded.created).toBe(true);

      // Files, so a developer who supplied no directory of their own still gets a real read rather
      // than an empty one — which for the Fixture Source would be an instruction to delete.
      expect((await readdir(directory)).length).toBeGreaterThan(0);

      const screen = dashboardConnectionsResponseSchema.parse(
        await (await getAsBrowser(api, "/api/dashboard/connections", fixture.browser)).json(),
      );

      expect(screen.connections).toHaveLength(1);
      expect(screen.connections[0]).toMatchObject({
        source_type: FIXTURE_SOURCE_TYPE,
        source_name: "Files on this computer",
        account_label: SEEDED_FIXTURE_DISPLAY_NAME,
        // `active`, and with the provider account bound — the pair `completeConnect` writes in one
        // transaction. A row inserted directly would be missing the second half.
        state: "active",
        // ⚠ Not the directory: the Fixture declares no readable account, so the folder it reads
        // never reaches a card; its label above names it.
        via_bastion: false,
        // Nothing has read it: the seed creates a Connection, it does not pretend a Device pulsed.
        last_read_at: null,
        file_count: 0,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("adds nothing on a second run", async () => {
    const fixture = await enrol();
    const directory = await mkdtemp(join(tmpdir(), "moat8-seed-test-"));

    try {
      const first = await seedInto(fixture, directory);
      const second = await seedInto(fixture, directory);

      expect(second).toMatchObject({ connectionId: first.connectionId, created: false });

      const screen = dashboardConnectionsResponseSchema.parse(
        await (await getAsBrowser(api, "/api/dashboard/connections", fixture.browser)).json(),
      );
      // A Sources screen that grows every time somebody reaches for the seed is a seed nobody uses
      // twice.
      expect(screen.connections).toHaveLength(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("connects distinct directories, refuses a duplicate and reconnects a seeded directory", async () => {
    const fixture = await enrol();
    const directory = await mkdtemp(join(tmpdir(), "moat8-connect-directories-"));
    const connect = api.app.get(ConnectService);

    try {
      const seeded = await seedInto(fixture, directory);
      const second = await connect.connectWithToken(fixture.scope, {
        sourceType: FIXTURE_SOURCE_TYPE,
        config: { directory: join(directory, "other") },
        token: "test",
      });
      expect(second.connectionId).not.toBe(seeded.connectionId);
      await expect(connect.connectWithToken(fixture.scope, {
        sourceType: FIXTURE_SOURCE_TYPE,
        config: { directory: `${directory}/` },
        token: "test",
      })).rejects.toMatchObject({ response: { details: { reason: "already_connected" } } });
      await expect(connect.reconnectWithToken(fixture.scope, seeded.connectionId, { token: "test" }))
        .resolves.toEqual({ connectionId: seeded.connectionId });
      expect(await api.app.get(ConnectionLifecycleService).list(fixture.scope)).toHaveLength(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
