import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { SourceCatalog } from "../../src/modules/ingestion/source-catalog.js";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { IBKR_SOURCE_TYPE } from "../../src/modules/ingestion/sources/ibkr/config.js";
import { defineIbkrSource } from "../../src/modules/ingestion/sources/ibkr/ibkr.js";
import { renderIbkrAccount, renderIbkrMonth, renderIbkrPositions } from "../../src/modules/ingestion/sources/ibkr/normalizer.js";
import { ibkrVaultPath } from "../../src/modules/ingestion/sources/ibkr/paths.js";
import type { IbkrAccountRaw, IbkrMonthRaw, IbkrPlacement, IbkrPositionsRaw } from "../../src/modules/ingestion/sources/ibkr/raw.js";
import { parseIbkrStatement } from "../../src/modules/ingestion/sources/ibkr/statement.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { FAKE_IBKR_TOKEN, type FakeIbkr, startFakeIbkr } from "../support/fake-ibkr.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { IBKR_ACCOUNT, IBKR_QUERY, IBKR_TODAY, type Scenario, WINDOW_1, aTrade, installIbkrStatements } from "../support/ibkr-harness.js";
import { ibkrStatementXml } from "../support/ibkr-statement-xml.js";
import { fanOutJobsFor, refreshExperimentalJobsFor, withFanOutQueue, withRefreshExperimentalQueue } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The IBKR Source against real Postgres: months as a unit of completeness, the experimental lane**. `RefreshService` → `SourceRuntime` → the walk of windows → the `Exporter` → `ReconciliationService`.
 * Only IBKR is fake. Paths and bytes are reached only through `ibkrVaultPath` and `renderIbkr*` — block C owns the
 * literals (`ibkr-normalizer.test.ts`, the golden files).
 *
 * The plugin sits on the fake's endpoints and a clock this file holds, with a no-wait pause and the lane's refill
 * lifted; reads are thirteen hours apart — the twelve-hour floor is real here too.
 */

const ALIAS = "Main account";
const T0 = IBKR_TODAY;
const HOUR = 3_600_000;
/** Past the twelve-hour floor. */
const NEXT = 13 * HOUR;
const FAIL = (code: number) => `<FlexStatementResponse><Status>Fail</Status><ErrorCode>${code}</ErrorCode></FlexStatementResponse>`;

const isNewest = (window: { readonly to: string }): boolean => window.to === WINDOW_1.to;
/** October 2025 is cut by the seam of windows 1 and 2; March 2026 sits inside window 1. */
const MARCH = Array.from({ length: 30 }, (_, index) => aTrade(`mar-${index + 1}`, `202603${String(index + 1).padStart(2, "0")}`));
const OCTOBER_NEW = aTrade("oct-w1", "20251025");
const OCTOBER_OLD = aTrade("oct-w2", "20251010");

/** What the usual account looks like: a full March, and an October split between windows 1 and 2. */
const usual = (extra: Partial<Scenario> = {}): Scenario => ({
  trades: (window) => (isNewest(window) ? [OCTOBER_NEW, ...MARCH] : window.from === "20241019" ? [OCTOBER_OLD] : []),
  ...extra,
});

describeIntegration("IBKR: months whole or not at all, and the experimental lane", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeIbkr;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;
  let clockMs = T0;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeIbkr();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);
    const real = defineIbkrSource(fake.endpoints, () => clockMs, async () => undefined);
    // ponytail: the lane's refill x100, as the other native read tests — the real 10 a minute would make a read last a minute
    const budget = Object.fromEntries(Object.entries(real.budget).map(([host, lane]) => [host, { ...lane, refillPerMinute: lane.refillPerMinute * 100 }]));
    api.app.get(SourceRegistry).register({ ...real, instructions: undefined, budget } as SourcePlugin);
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

  /** A Vault with one active IBKR Connection, as a completed connect leaves it. */
  const aConnectedVault = async (): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({ api, google, schema, identity: { sub: `ibkr-read-${newUuidV7()}`, email: `ibkr-read-${newUuidV7()}@example.com` } });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, { sourceType: IBKR_SOURCE_TYPE, typedName: null, config: { queryId: IBKR_QUERY } });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: IBKR_ACCOUNT,
      accountName: ALIAS,
      nameEntersPath: { orElse: "Interactive Brokers" },
      credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: FAKE_IBKR_TOKEN }) },
    });
    return { scope: account.scope, connectionId: created.id };
  };

  const readAt = async (fixture: Fixture, atMs: number, failedReads = 0): Promise<void> => {
    clockMs = atMs;
    const at = new Date(atMs);
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    expect(await readVault(refresh, fixture.scope, at)).toEqual({ kind: "refreshed", connections: 1, failedReads, skippedByInterval: 0 });
  };

  interface ManifestRow {
    readonly source_object_id: string;
    readonly kind: string;
    readonly path: string;
    readonly content_hash: string | null;
  }

  const rowsOf = async (scope: VaultScope): Promise<ManifestRow[]> =>
    (await schema.query<ManifestRow>("select source_object_id, kind, path, content_hash from manifest_files where vault_id = $1 order by path", [scope.vaultId])).rows;

  const stateOf = async (connectionId: string): Promise<string> => (await schema.query<{ state: string }>("select state from connections where id = $1", [connectionId])).rows[0]!.state;

  // ── What the files must be, by the renderers ─────────────────────────────────────────────────

  const placement: IbkrPlacement = { account: IBKR_ACCOUNT, accountAlias: ALIAS, accountCurrency: "USD", accountType: "INDIVIDUAL", connectionName: ALIAS };
  /** The rows exactly as the reader keeps them: through the parser, not by hand. */
  const rowsAsRead = (trades: readonly Record<string, string>[]) => parseIbkrStatement(installedXml(trades)).trades;
  const installedXml = (trades: readonly Record<string, string>[]): string =>
    `<FlexQueryResponse><FlexStatements><FlexStatement accountId="${IBKR_ACCOUNT}" fromDate="20260101" toDate="20260101"><AccountInformation/><OpenPositions/><Trades>${trades.map((trade) => `<Trade ${Object.entries(trade).map(([key, value]) => `${key}="${value}"`).join(" ")}/>`).join("")}</Trades><CashTransactions/><Transfers/><CorporateActions/></FlexStatement></FlexStatements></FlexQueryResponse>`;
  const monthRaw = (month: string, trades: readonly Record<string, string>[]): IbkrMonthRaw => ({ ...placement, kind: "month", month, trades: rowsAsRead(trades), cash: [], transfers: [], corporateActions: [] });
  const positionsRaw = (): IbkrPositionsRaw => ({
    ...placement,
    kind: "positions",
    asOf: WINDOW_1.to,
    positions: parseIbkrStatement(
      `<FlexQueryResponse><FlexStatements><FlexStatement accountId="${IBKR_ACCOUNT}" fromDate="20260101" toDate="20260101"><OpenPositions><OpenPosition symbol="AAA" position="5" currency="USD"/></OpenPositions></FlexStatement></FlexStatements></FlexQueryResponse>`,
    ).positions,
  });
  const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
  const pathOf = (raw: IbkrMonthRaw | IbkrPositionsRaw | IbkrAccountRaw): string => ibkrVaultPath(raw).segments.join("/");
  /** The harness's default Cash Report and NAV of window 1, through the parser [D18]. */
  const accountRaw = (): IbkrAccountRaw => {
    const parsed = parseIbkrStatement(ibkrStatementXml({ accountId: IBKR_ACCOUNT, fromDate: WINDOW_1.from, toDate: WINDOW_1.to }));
    return { ...placement, kind: "account", asOf: WINDOW_1.to, balances: parsed.balances, nav: parsed.nav };
  };

  const POSITIONS = { path: pathOf(positionsRaw()), hash: sha(renderIbkrPositions(positionsRaw())) };
  const ACCOUNT = { path: pathOf(accountRaw()), hash: sha(renderIbkrAccount(accountRaw())) };
  const OCTOBER = { path: pathOf(monthRaw("2025-10", [])), hash: sha(renderIbkrMonth(monthRaw("2025-10", [OCTOBER_NEW, OCTOBER_OLD]))) };
  const MARCH_FILE = (extra: readonly Record<string, string>[] = []) => ({ path: pathOf(monthRaw("2026-03", [])), hash: sha(renderIbkrMonth(monthRaw("2026-03", [...MARCH, ...extra]))) });
  const filesOf = (rows: readonly ManifestRow[]): Record<string, string | null> => Object.fromEntries(rows.map((row) => [row.path, row.content_hash]));

  it("⚠ lands positions.md and one file per month with rows, at the renderers' bytes — and a second read creates nothing", async () => {
    const fixture = await aConnectedVault();
    installIbkrStatements(fake, usual());

    await readAt(fixture, T0);

    const first = await rowsOf(fixture.scope);
    expect(filesOf(first)).toEqual({ [POSITIONS.path]: POSITIONS.hash, [ACCOUNT.path]: ACCOUNT.hash, [OCTOBER.path]: OCTOBER.hash, [MARCH_FILE().path]: MARCH_FILE().hash });

    await readAt(fixture, T0 + NEXT);

    expect(await rowsOf(fixture.scope)).toEqual(first);
  }, 90_000);

  it("⚠ a month that vanishes from the statement keeps its file — an experimental Source deletes nothing [plan §13]", async () => {
    const fixture = await aConnectedVault();
    installIbkrStatements(fake, usual());
    await readAt(fixture, T0);
    const first = await rowsOf(fixture.scope);

    installIbkrStatements(fake, { trades: () => [] });
    await readAt(fixture, T0 + NEXT);

    expect(filesOf(await rowsOf(fixture.scope))).toEqual(filesOf(first));
  }, 90_000);

  describeUnitOfCompleteness();

  function describeUnitOfCompleteness(): void {
    it("⚠ a row of an unparsed date in window 1 leaves every month file as it was", async () => {
      const fixture = await aConnectedVault();
      installIbkrStatements(fake, usual());
      await readAt(fixture, T0);
      const first = await rowsOf(fixture.scope);

      const newTrade = aTrade("mar-31", "20260331");
      installIbkrStatements(fake, { trades: (window) => (isNewest(window) ? [OCTOBER_NEW, ...MARCH, newTrade, aTrade("bad", "BAD")] : window.from === "20241019" ? [OCTOBER_OLD] : []) });
      await readAt(fixture, T0 + NEXT);

      expect(filesOf(await rowsOf(fixture.scope))).toEqual(filesOf(first));
    }, 90_000);

    it.each([
      ["a neighbouring window that fails at the seam", (window: { readonly from: string }) => (window.from === "20241019" ? { xml: FAIL(1003) } : undefined)],
      ["a window that answers a shorter span than asked", (window: { readonly from: string; readonly to: string }) => (window.from === "20241019" ? { bounds: { from: window.from, to: "20250601" } } : undefined)],
    ])("⚠ %s: the month cut by the seam keeps its old bytes, the months wholly inside window 1 are refreshed", async (_name, answer) => {
      const fixture = await aConnectedVault();
      installIbkrStatements(fake, usual());
      await readAt(fixture, T0);

      const newTrade = aTrade("mar-31", "20260331");
      installIbkrStatements(fake, usual({ trades: (window) => (isNewest(window) ? [OCTOBER_NEW, ...MARCH, newTrade] : []), answer: (window) => answer(window) }));
      await readAt(fixture, T0 + NEXT);

      expect(filesOf(await rowsOf(fixture.scope))).toEqual({
        [POSITIONS.path]: POSITIONS.hash, [ACCOUNT.path]: ACCOUNT.hash,
        // October: window 2 never arrived, so the file is not rewritten with half of it.
        [OCTOBER.path]: OCTOBER.hash,
        [MARCH_FILE([newTrade]).path]: MARCH_FILE([newTrade]).hash,
      });
    }, 90_000);

    it.each(["Transfers", "CorporateActions"])("⚠ %s gone from the Query: every file as it was, nothing issued, the Connection asks to be reconnected", async (section) => {
      const fixture = await aConnectedVault();
      installIbkrStatements(fake, usual());
      await readAt(fixture, T0);
      const first = await rowsOf(fixture.scope);

      installIbkrStatements(fake, usual({ omit: () => [section] }));
      await readAt(fixture, T0 + NEXT, 1);

      expect(await rowsOf(fixture.scope)).toEqual(first);
      expect(await stateOf(fixture.connectionId)).toBe("needs_reconnect");
    }, 90_000);
  }

  it("⚠ puts an IBKR read on refresh-experimental, and on no other lane", async () => {
    const fixture = await aConnectedVault();

    // The wall clock, not T0: the fan-out checks the Vault's warmth against it.
    await pulses.pulse(fixture.scope, { manifestVersion: null }, new Date());
    const [fanOut] = await fanOutJobsFor(api.queuePrefix, fixture.scope.vaultId);
    if (!fanOut) throw new Error("no fan-out job");
    await api.app.get(RefreshConsumer).process(fanOut);

    expect((await refreshExperimentalJobsFor(api.queuePrefix, fixture.scope.vaultId)).map((job) => String(job.id))).toEqual([`read ${fixture.connectionId}`]);
    await withFanOutQueue(api.queuePrefix, (queue) => queue.obliterate({ force: true }));
    await withRefreshExperimentalQueue(api.queuePrefix, (queue) => queue.obliterate({ force: true }));
  }, 60_000);

  // Last: the catalog keeps a switched-off Source off for the rest of the boot.
  it("⚠ switched off (EXPERIMENTAL_SOURCES_OFF=ibkr) it is not read at all, and its files stay", async () => {
    const fixture = await aConnectedVault();
    installIbkrStatements(fake, usual());
    await readAt(fixture, T0);
    const first = await rowsOf(fixture.scope);
    fake.requests.length = 0;

    api.app.get(SourceCatalog).switchOffExperimental(IBKR_SOURCE_TYPE);
    clockMs = T0 + NEXT;
    await pulses.pulse(fixture.scope, { manifestVersion: null }, new Date(clockMs));
    expect(await readVault(refresh, fixture.scope, new Date(clockMs))).toEqual({ kind: "refreshed", connections: 1, failedReads: 0, skippedByInterval: 1 });

    expect(fake.requests).toEqual([]);
    expect(await rowsOf(fixture.scope)).toEqual(first);
  }, 60_000);
});
