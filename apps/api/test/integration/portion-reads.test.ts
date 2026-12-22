import { type MockInstance, afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { AccountDeleting } from "../../src/modules/billing/access.service.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import { type Step, resumable } from "../../src/modules/ingestion/resumable.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault, refreshWith } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type TestRaw, aTestPlugin, anEntity } from "../support/source-plugin.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **A running walk lands its files as it goes**.
 *
 * The runtime here lands a portion after **every** store (`ReadBounds` at zero), so each Extractor
 * below can look at the Manifest between two yields and see what a Device would see mid-read.
 */
describeIntegration("a walk that lands portions while it reads", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;
  let capture: MockInstance<AnalyticsService["capture"]>;

  /** What each Connection's walk does, between and around its yields. */
  const walks = new Map<string, (scope: VaultScope) => AsyncGenerator<Entity<TestRaw>, void>>();
  const scopes = new Map<string, VaultScope>();

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    refresh = refreshWith(api.app, { bounds: { firstPortionMs: 0, portionEveryMs: 0 } });
    pulses = api.app.get(PulseService);
    capture = vi.spyOn(api.app.get(AnalyticsService), "capture").mockImplementation(() => undefined);

    api.app.get(SourceRegistry).register(
      aTestPlugin({
        extractor: {
          enumerate: (_session, context) =>
            resumable(
              (async function* (): AsyncGenerator<Step<Entity<TestRaw>>, void> {
                const walk = walks.get(context.connectionId);
                const scope = scopes.get(context.connectionId);
                if (!walk || !scope) throw new Error("no walk scripted for this Connection");
                for await (const entity of walk(scope)) yield { kind: "entity", entity };
              })(),
            ),
        },
      }),
    );
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await api?.close();
    await google?.close();
  });


  interface Fixture {
    readonly scope: VaultScope;
    readonly accountId: string;
    readonly connectionId: string;
  }

  const aConnectedVault = async (): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `portions-${newUuidV7()}`, email: `portions-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, {
      sourceType: "test-source",
      typedName: "a Source that walks for hours",
      config: {},
    });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: `person-${created.id}@example.test`,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "never-sent" }) },
    });
    scopes.set(created.id, account.scope);
    return { scope: account.scope, accountId: account.accountId, connectionId: created.id };
  };

  const T0 = new Date("2026-09-30T09:00:00.000Z");
  const after = (ms: number): Date => new Date(T0.getTime() + ms);

  const readAt = async (fixture: Fixture, at: Date) => {
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    return readVault(refresh, fixture.scope, at);
  };

  /** The Manifest as a Device would page it: object ids, by path. */
  const idsIn = async (scope: VaultScope): Promise<string[]> => {
    const { rows } = await schema.query<{ source_object_id: string }>(
      "select source_object_id from manifest_files where vault_id = $1 order by path",
      [scope.vaultId],
    );
    return rows.map((row) => row.source_object_id);
  };

  const versionOf = async (scope: VaultScope): Promise<string> => {
    const { rows } = await schema.query<{ manifest_version: string }>("select manifest_version from vaults where id = $1", [
      scope.vaultId,
    ]);
    return rows[0]?.manifest_version ?? "";
  };

  const stampsOf = async (connectionId: string) => {
    const { rows } = await schema.query<{ last_read_at: Date | null; last_read_failed_at: Date | null }>(
      "select last_read_at, last_read_failed_at from connections where id = $1",
      [connectionId],
    );
    return rows[0];
  };

  const idOf = (id: string): string => anEntity(id).stableId as string;

  it("puts the first file in the Manifest, and moves the version, while the walk still runs", async () => {
    const fixture = await aConnectedVault();
    const midRead: { ids: string[]; version: string }[] = [];
    walks.set(fixture.connectionId, async function* (scope) {
      yield anEntity("a");
      midRead.push({ ids: await idsIn(scope), version: await versionOf(scope) });
      yield anEntity("b");
    });

    expect(await readAt(fixture, T0)).toMatchObject({ kind: "refreshed", failedReads: 0 });

    expect(midRead).toEqual([{ ids: [idOf("a")], version: "1" }]);
    expect(await idsIn(fixture.scope)).toEqual([idOf("a"), idOf("b")]);
    expect((await stampsOf(fixture.connectionId))?.last_read_at).not.toBeNull();
  });

  it("deletes nothing mid-read; the final land of the complete pass still does", async () => {
    const fixture = await aConnectedVault();
    walks.set(fixture.connectionId, async function* () {
      yield anEntity("a");
      yield anEntity("b");
    });
    await readAt(fixture, T0);

    const midRead: string[][] = [];
    walks.set(fixture.connectionId, async function* (scope) {
      yield anEntity("b", "b, edited");
      midRead.push(await idsIn(scope));
    });
    await readAt(fixture, after(45_000));

    expect(midRead).toEqual([[idOf("a"), idOf("b")]]);
    expect(await idsIn(fixture.scope)).toEqual([idOf("b")]);
  });

  it("leaves an object that moves onto a still-held path to the final land", async () => {
    // `x` comes back as another kind under the same path: a different identity, so a different row.
    // A portion never deletes, so upserting it would collide with the old row and fail the read;
    // the final land deletes the old row first and places the new one.
    const fixture = await aConnectedVault();
    walks.set(fixture.connectionId, async function* () {
      yield anEntity("x");
    });
    await readAt(fixture, T0);

    walks.set(fixture.connectionId, async function* () {
      yield { ...anEntity("x"), kind: "page" };
    });
    expect(await readAt(fixture, after(45_000))).toMatchObject({ kind: "refreshed", failedReads: 0 });

    const { rows } = await schema.query<{ kind: string }>("select kind from manifest_files where vault_id = $1", [
      fixture.scope.vaultId,
    ]);
    expect(rows).toEqual([{ kind: "page" }]);
  });

  it("stops the read at the first portion after a disconnect, and stamps nothing", async () => {
    const fixture = await aConnectedVault();
    const asked: string[] = [];
    walks.set(fixture.connectionId, async function* (scope) {
      for (const id of ["a", "b", "c"]) {
        asked.push(id);
        yield anEntity(id);
        if (id === "a") await api.app.get(ConnectionLifecycleService).disconnect(scope, fixture.connectionId);
      }
    });

    expect(await readAt(fixture, T0)).toMatchObject({ kind: "refreshed", failedReads: 0 });

    // `b`'s portion found the Connection gone, so `c` was never asked for; the purge took `a`.
    expect(asked).toEqual(["a", "b"]);
    expect(await idsIn(fixture.scope)).toEqual([]);
    expect(await stampsOf(fixture.connectionId)).toEqual({ last_read_at: null, last_read_failed_at: null });
  });
  it("a portion that changes no row leaves the version where it was, even at 0", async () => {
    const fixture = await aConnectedVault();
    const { rows } = await schema.query<{ connected_at: Date }>("select connected_at from connections where id = $1", [
      fixture.connectionId,
    ]);
    const reconciliation = api.app.get(ReconciliationService);

    // Version 0: the bump from 0 belongs to a deletion-capable read, never to a portion.
    const empty = await reconciliation.reconcilePortion(fixture.scope, fixture.connectionId, [], rows[0]?.connected_at ?? null);
    expect(empty).toMatchObject({ versionBumped: false, manifestVersion: 0n });
    expect(await versionOf(fixture.scope)).toBe("0");

    walks.set(fixture.connectionId, async function* () {
      yield anEntity("a");
    });
    await readAt(fixture, T0);
    expect(await versionOf(fixture.scope)).toBe("1");

    // The same object again, unchanged: its portion writes no row, so nothing moves.
    const midRead: string[] = [];
    walks.set(fixture.connectionId, async function* (scope) {
      yield anEntity("a");
      midRead.push(await versionOf(scope));
    });
    await readAt(fixture, after(45_000));
    expect(midRead).toEqual(["1"]);
    expect(await versionOf(fixture.scope)).toBe("1");
  });

  it("sends vault_first_data_ready from the portion that moves the Vault 0 -> 1, and never again", async () => {
    const fixture = await aConnectedVault();
    const sent = () => capture.mock.calls.filter(([event]) => event === "vault_first_data_ready");
    capture.mockClear();
    const midRead: number[] = [];
    walks.set(fixture.connectionId, async function* () {
      yield anEntity("a");
      // The Account lookup is fire and forget, so wait for it here, while the walk still runs.
      await vi.waitFor(() => expect(sent()).toHaveLength(1));
      midRead.push(sent().length);
      yield anEntity("b");
    });

    await readAt(fixture, T0);
    // Long enough for a second send, had the next portion or the final land made one.
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(midRead).toEqual([1]);
    expect(sent()).toEqual([["vault_first_data_ready", expect.anything(), {}, { at: T0, onceKey: fixture.scope.vaultId }]]);
  });
  it("Account deletion lands only safe portions, keeps unseen files and progress, then catches up on ordinary demand", async () => {
    // Deletion is a billing operation: with billing switched off nothing can mark an Account deleting.
    const config = api.app.get(ConfigService).config;
    Object.assign(config, { billingEnabled: true });
    onTestFinished(() => { Object.assign(config, { billingEnabled: false }); });
    const fixture = await aConnectedVault();
    walks.set(fixture.connectionId, async function* () {yield anEntity("old");});
    await readAt(fixture, T0);
    const before = await stampsOf(fixture.connectionId);
    await schema.query("update connections set cursor = $1 where id = $2", [JSON.stringify({page: "old"}), fixture.connectionId]);
    walks.set(fixture.connectionId, async function* () {
      yield anEntity("safe");
      await schema.query("insert into billing_accounts (account_id,deleting) values ($1,true) on conflict (account_id) do update set deleting=true", [fixture.accountId]);
      yield anEntity("refused");
    });
    await expect(readAt(fixture, after(45_000))).rejects.toBeInstanceOf(AccountDeleting);
    expect(await idsIn(fixture.scope)).toEqual([idOf("old"), idOf("safe")]);
    expect(await stampsOf(fixture.connectionId)).toEqual(before);
    const progress = await schema.query<{cursor: unknown; state: string}>("select cursor, state from connections where id = $1", [fixture.connectionId]);
    expect(progress.rows[0]).toEqual({cursor: JSON.stringify({page: "old"}), state: "active"});
    await schema.query("update billing_accounts set deleting=false where account_id=$1", [fixture.accountId]);
    walks.set(fixture.connectionId, async function* () {yield anEntity("safe"); yield anEntity("refused");});
    expect(await readAt(fixture, after(90_000))).toMatchObject({kind: "refreshed", failedReads: 0});
    expect(await idsIn(fixture.scope)).toEqual([idOf("refused"), idOf("safe")]);
    expect((await stampsOf(fixture.connectionId))?.last_read_at).not.toEqual(before?.last_read_at);
  });

});
