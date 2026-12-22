import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { RequestBudgetDeclarations } from "../../src/modules/ingestion/request-budget.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { FirefliesConfig } from "../../src/modules/ingestion/sources/fireflies/config.js";
import { defineFirefliesSource } from "../../src/modules/ingestion/sources/fireflies/fireflies.js";
import { renderFirefliesMeeting } from "../../src/modules/ingestion/sources/fireflies/normalizer.js";
import type { FirefliesMeetingRaw } from "../../src/modules/ingestion/sources/fireflies/raw.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeFireflies, type FakeFirefliesMeetingInput, FAKE_FIREFLIES_API_KEY, startFakeFireflies } from "../support/fake-fireflies.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import {
  GOLDEN_CONNECTION_NAME,
  GOLDEN_SENTENCES,
  GOLDEN_SUMMARY,
  GOLDEN_USER_ID,
  aFirefliesMeeting,
  aProcessingFirefliesMeeting,
  firefliesRawOf,
} from "../support/fireflies-meeting.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The Fireflies Source against real Postgres: the version diff, deletion, the promotion and Prepare**
 * — seam 1's half that needs a database [fireflies-connector spec, Testing Decisions; seam 3's
 * promotion]. `RefreshService` → `SourceRuntime` → the census → the diff against
 * `manifest_files.source_version` → `fetchObject` → the `Exporter` → `ReconciliationService`. Only
 * Fireflies is fake.
 *
 * Overrides, as `integration/tldv-read.test.ts` makes them: the plugin on the fake's endpoints and a
 * clock this file holds, registered under its own `sourceType` with its Entities stamped, the lane's
 * refill lifted. Reads are an hour and a minute apart: the floor is real here too.
 */

const FIREFLIES_UNDER_TEST = "fireflies_under_test";
const ACCOUNT_SEGMENT = `${GOLDEN_CONNECTION_NAME}__${GOLDEN_USER_ID}`;
const T0 = Date.parse("2026-09-30T10:00:00Z");
const MINUTE = 60_000;
/** Past the one-hour floor. */
const NEXT = 61 * MINUTE;
/** Meetings that ended this morning: `b0` for every read below, so only the digest can move a version. */
const MORNING = Date.parse("2026-09-30T06:00:00Z");

function unpaced(budget: RequestBudgetDeclarations): RequestBudgetDeclarations {
  return Object.fromEntries(
    Object.entries(budget).map(([key, declaration]) => [key, { ...declaration, refillPerMinute: declaration.refillPerMinute * 100 }]),
  );
}

function stamped(
  extractor: CensusExtractor<FirefliesConfig, FirefliesMeetingRaw>,
): CensusExtractor<FirefliesConfig, FirefliesMeetingRaw> {
  return {
    ...extractor,
    fetchObject: async (session, context, ref): Promise<Entity<FirefliesMeetingRaw>> => ({
      ...(await extractor.fetchObject(session, context, ref)),
      sourceType: FIREFLIES_UNDER_TEST,
    }),
  };
}

describeIntegration("Fireflies: the version diff, deletion, the promotion and Prepare", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeFireflies;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;
  let clockMs = T0;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeFireflies();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);

    const real = defineFirefliesSource(fake.endpoints, () => clockMs);
    api.app.get(SourceRegistry).register({
      ...real,
      sourceType: FIREFLIES_UNDER_TEST,
      instructions: undefined,
      extractor: stamped(real.extractor as CensusExtractor<FirefliesConfig, FirefliesMeetingRaw>),
      budget: unpaced(real.budget),
    } as SourcePlugin);
  }, 60_000);

  beforeEach(() => {
    fake.reset();
    clockMs = T0;
  });

  afterAll(async () => {
    await api?.close();
    await fake?.close();
    await google?.close();
  });

  interface Fixture {
    readonly scope: VaultScope;
    readonly connectionId: string;
  }

  /** A Vault with one active Connection, as a completed paste connect leaves it: named after the account. */
  const aConnectedVault = async (): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `fireflies-${newUuidV7()}`, email: `fireflies-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, { sourceType: FIREFLIES_UNDER_TEST, typedName: null, config: {} });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: GOLDEN_USER_ID,
      accountName: GOLDEN_CONNECTION_NAME,
      nameEntersPath: { orElse: "Fireflies" },
      credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: FAKE_FIREFLIES_API_KEY }) },
    });
    return { scope: account.scope, connectionId: created.id };
  };

  const readAt = async (fixture: Fixture, atMs: number): Promise<void> => {
    clockMs = atMs;
    const at = new Date(atMs);
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    expect(await readVault(refresh, fixture.scope, at)).toEqual({
      kind: "refreshed",
      connections: 1,
      failedReads: 0,
      skippedByInterval: 0,
    });
  };

  interface ManifestRow {
    readonly source_object_id: string;
    readonly kind: string;
    readonly path: string;
    readonly source_version: string | null;
    readonly content_hash: string | null;
  }

  const rowsOf = async (scope: VaultScope): Promise<ManifestRow[]> =>
    (
      await schema.query<ManifestRow>(
        "select source_object_id, kind, path, source_version, content_hash from manifest_files where vault_id = $1 order by path",
        [scope.vaultId],
      )
    ).rows;

  const aMeeting = (id: string, extra: Partial<FakeFirefliesMeetingInput> = {}): FakeFirefliesMeetingInput =>
    aFirefliesMeeting({ id, date: MORNING, transcript_url: `https://app.fireflies.ai/view/${id}`, ...extra });

  const pathOf = (meeting: FakeFirefliesMeetingInput): string =>
    `fireflies/${ACCOUNT_SEGMENT}/2026/09/2026-09-30 ${meeting.title}__${meeting.id}.md`;

  const hashOf = (meeting: FakeFirefliesMeetingInput, given: Partial<FirefliesMeetingRaw> = {}): string =>
    createHash("sha256")
      .update(renderFirefliesMeeting(firefliesRawOf(meeting, { band: "b0", ...given })), "utf8")
      .digest("hex");

  it("moves a renamed meeting's file for one light call and one fetch", async () => {
    const fixture = await aConnectedVault();
    const meeting = aMeeting("mtg-a");
    fake.add(meeting);
    await readAt(fixture, T0);
    expect((await rowsOf(fixture.scope)).map((row) => row.path)).toEqual([pathOf(meeting)]);

    fake.update("mtg-a", { title: "Quarterly review" });
    fake.requests.length = 0;
    await readAt(fixture, T0 + NEXT);

    const renamed = { ...meeting, title: "Quarterly review" };
    expect(fake.callsOf("transcripts")).toBe(1);
    expect(fake.fetchCallsOf("mtg-a")).toEqual(["full ok"]);
    const rows = await rowsOf(fixture.scope);
    expect(rows.map((row) => row.path)).toEqual([pathOf(renamed)]);
    expect(rows[0]?.content_hash).toBe(hashOf(renamed));
  }, 60_000);

  it("⚠ heals a processing meeting once Fireflies has finished it [spec §4.4, §5.3]", async () => {
    const fixture = await aConnectedVault();
    const processing = aProcessingFirefliesMeeting({ id: "mtg-fresh", date: MORNING });
    fake.add(processing);
    await readAt(fixture, T0);
    const [pending] = await rowsOf(fixture.scope);
    expect(pending?.content_hash).toBe(hashOf(processing, { transcript: { state: "notReady" }, summary: { state: "notReady" } }));

    const finished = { meeting_info: { summary_status: "processed" }, sentences: GOLDEN_SENTENCES, summary: GOLDEN_SUMMARY };
    fake.update("mtg-fresh", finished);
    await readAt(fixture, T0 + NEXT);

    const [healed] = await rowsOf(fixture.scope);
    expect(healed?.path).toBe(pending?.path);
    expect(healed?.content_hash).toBe(hashOf({ ...processing, ...finished }));
    expect(fake.fetchCallsOf("mtg-fresh")).toEqual(["full ok", "full ok"]);
  }, 60_000);

  it("⚠⚠ reads a Connection the experimental Source left behind natively — old rows leave, the folder stays [spec §12.1]", async () => {
    const fixture = await aConnectedVault();
    // As the experimental Source left it: kind `transcript` under `<name>__<user_id>/transcript/`, no cursor.
    for (const id of ["mtg-a", "mtg-b"]) {
      await schema.query(
        `insert into manifest_files (id, vault_id, connection_id, path, content_hash, size_bytes, kind, source_type, source_object_id)
         values ($1, $2, $3, $4, $5, 10, 'transcript', $6, $7)`,
        [newUuidV7(), fixture.scope.vaultId, fixture.connectionId, `fireflies/${ACCOUNT_SEGMENT}/transcript/${id}.md`, `sha256-${id}`, FIREFLIES_UNDER_TEST, id],
      );
    }
    const a = aMeeting("mtg-a");
    const b = aMeeting("mtg-b", { title: "Design review" });
    fake.add(a);
    fake.add(b);

    await readAt(fixture, T0);

    const rows = await rowsOf(fixture.scope);
    expect(rows.map((row) => [row.kind, row.path])).toEqual([
      ["meeting", pathOf(b)],
      ["meeting", pathOf(a)],
    ]);
    expect(rows.every((row) => row.path.startsWith(`fireflies/${ACCOUNT_SEGMENT}/`))).toBe(true);
  }, 60_000);
});
