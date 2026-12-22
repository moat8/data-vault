import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MockInstance, afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { ConnectService } from "../../src/modules/connections/connect.service.js";
import { FIXTURE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/fixture-source.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **`source_first_read_finished`, `source_read_failed`, `source_needs_reconnect` and
 * `source_disconnected`**  — sent by the
 * real `RefreshService`, `ConnectionLifecycleService` and `ConnectService.disconnect`, each once per
 * fact, as the Vault's Account. The Fixture Source fails as a Source when its directory is absent.
 */
describeIntegration("read and disconnect events", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let refresh: RefreshService;
  let capture: MockInstance<AnalyticsService["capture"]>;
  const directories: string[] = [];

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { FIXTURE_SOURCE_ENABLED: "true" } });
    refresh = api.app.get(RefreshService);
    capture = vi.spyOn(api.app.get(AnalyticsService), "capture").mockImplementation(() => undefined);
  }, 60_000);

  afterEach(() => capture.mockClear());

  afterAll(async () => {
    vi.restoreAllMocks();
    await api.close();
    await google.close();
    for (const directory of directories) await rm(directory, { recursive: true, force: true });
  });

  const enrol = (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: `events-${nonce}`, email: `events-${nonce}@example.com` } });
  };

  const aReadableDirectory = async (file = "kept.md"): Promise<string> => {
    const directory = await mkdtemp(join(tmpdir(), "moat8-read-events-"));
    directories.push(directory);
    await writeFile(join(directory, file), "the hedge needs cutting", "utf8");
    return directory;
  };

  const anAbsentDirectory = (): string => {
    const directory = join(tmpdir(), `moat8-read-events-absent-${newUuidV7()}`);
    directories.push(directory);
    return directory;
  };

  const connect = async (fixture: TestAccountFixture, directory: string): Promise<string> => {
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(fixture.scope, {
      sourceType: FIXTURE_SOURCE_TYPE,
      typedName: "local samples",
      config: { directory },
    });
    await lifecycle.completeConnect(fixture.scope, created.id, {
      providerAccountId: directory,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "the-fixture-never-sends-this" }) },
    });
    return created.id;
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
  };

  /** The events of these names, as they were captured. */
  const sent = (...names: string[]) => capture.mock.calls.filter(([event]) => names.includes(event));
  /** Long enough for an Account lookup that was going to send to have sent. */
  const settled = () => new Promise((resolve) => setTimeout(resolve, 250));

  it("the first read that lands sends source_first_read_finished once; the next sends nothing", async () => {
    const fixture = await enrol();
    const connectionId = await connect(fixture, await aReadableDirectory());
    await pulse(fixture);

    const at = new Date();
    await readVault(refresh, fixture.scope, at);
    await vi.waitFor(() =>
      expect(sent("source_first_read_finished")).toEqual([
        [
          "source_first_read_finished",
          { accountId: fixture.accountId },
          { source_type: FIXTURE_SOURCE_TYPE, experimental: false },
          { at, onceKey: connectionId },
        ],
      ]),
    );

    capture.mockClear();
    await readVault(refresh, fixture.scope, new Date(at.getTime() + 1_000));
    await settled();
    expect(sent("source_first_read_finished")).toEqual([]);
  });

  it("the read that makes Manifest version 1 sends vault_first_data_ready; later reads, even a new Source's first, send nothing", async () => {
    const fixture = await enrol();
    await connect(fixture, await aReadableDirectory());
    await pulse(fixture);

    const at = new Date();
    await readVault(refresh, fixture.scope, at);
    await vi.waitFor(() =>
      expect(sent("vault_first_data_ready")).toEqual([
        ["vault_first_data_ready", { accountId: fixture.accountId }, {}, { at, onceKey: fixture.scope.vaultId }],
      ]),
    );

    await settled();
    capture.mockClear();
    // The same files again: nothing changed, so the Manifest stays at 1 and nothing is sent.
    await readVault(refresh, fixture.scope, new Date(at.getTime() + 1_000));
    await settled();
    expect(sent("vault_first_data_ready")).toEqual([]);

    const second = await connect(fixture, await aReadableDirectory("second.md"));
    await readVault(refresh, fixture.scope, new Date(at.getTime() + 2_000));
    await settled();
    // The second Source's first read landed, and bumped the Manifest past 1.
    expect(sent("source_first_read_finished").map(([, , , options]) => options?.onceKey)).toEqual([second]);
    expect(sent("vault_first_data_ready")).toEqual([]);
  });

  it("a failed read sends source_read_failed with the api's kind; the same failure again sends nothing", async () => {
    const fixture = await enrol();
    const directory = anAbsentDirectory();
    await connect(fixture, directory);
    await pulse(fixture);

    const failedAt = new Date();
    await readVault(refresh, fixture.scope, failedAt);
    const failed = [
      "source_read_failed",
      { accountId: fixture.accountId },
      // An absent directory is the Fixture classifier's `fatal`; no read has landed, so it is the first.
      { source_type: FIXTURE_SOURCE_TYPE, experimental: false, failure_kind: "fatal", is_first: true },
      { at: failedAt },
    ];
    await vi.waitFor(() => expect(sent("source_read_failed")).toEqual([failed]));

    capture.mockClear();
    await readVault(refresh, fixture.scope, new Date(failedAt.getTime() + 1_000));
    await settled();
    expect(sent("source_read_failed")).toEqual([]);

    // A read that lands clears the kind, so the next failure is new again — and no longer the first.
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "back.md"), "the hedge is cut", "utf8");
    await readVault(refresh, fixture.scope, new Date(failedAt.getTime() + 2_000));
    await rm(directory, { recursive: true, force: true });
    const againAt = new Date(failedAt.getTime() + 3_000);
    await readVault(refresh, fixture.scope, againAt);
    await vi.waitFor(() =>
      expect(sent("source_read_failed")).toEqual([
        [
          "source_read_failed",
          { accountId: fixture.accountId },
          { source_type: FIXTURE_SOURCE_TYPE, experimental: false, failure_kind: "fatal", is_first: false },
          { at: againAt },
        ],
      ]),
    );
  });

  it("a sender that throws never fails the read", async () => {
    const fixture = await enrol();
    const connectionId = await connect(fixture, await aReadableDirectory());
    await pulse(fixture);
    capture.mockImplementationOnce(() => {
      throw new Error("the sender broke");
    });

    await expect(readVault(refresh, fixture.scope, new Date())).resolves.toMatchObject({ failedReads: 0 });
    const { rows } = await schema.query<{ last_read_at: Date | null }>("select last_read_at from connections where id = $1", [
      connectionId,
    ]);
    expect(rows[0]?.last_read_at).not.toBeNull();
  });

  it("the move to needs_reconnect sends source_needs_reconnect once, without its reason", async () => {
    const fixture = await enrol();
    const connectionId = await connect(fixture, await aReadableDirectory());
    const lifecycle = api.app.get(ConnectionLifecycleService);

    await lifecycle.markNeedsReconnect(fixture.scope, connectionId, "invalid_grant", false);
    await lifecycle.markNeedsReconnect(fixture.scope, connectionId, "invalid_grant", false);
    await settled();

    expect(sent("source_needs_reconnect")).toEqual([
      ["source_needs_reconnect", { accountId: fixture.accountId }, { source_type: FIXTURE_SOURCE_TYPE, experimental: false }, {}],
    ]);
  });

  it("a disconnect sends source_disconnected once; a sender that throws does not fail it", async () => {
    const fixture = await enrol();
    const connectionId = await connect(fixture, await aReadableDirectory());
    const connections = api.app.get(ConnectService);

    await connections.disconnect(fixture.scope, connectionId);
    await vi.waitFor(() =>
      expect(sent("source_disconnected")).toEqual([
        ["source_disconnected", { accountId: fixture.accountId }, { source_type: FIXTURE_SOURCE_TYPE, experimental: false }, {}],
      ]),
    );

    const other = await connect(fixture, await aReadableDirectory());
    capture.mockImplementationOnce(() => {
      throw new Error("the sender broke");
    });
    await expect(connections.disconnect(fixture.scope, other)).resolves.toMatchObject({ providerGrantRemains: true });
  });
});
