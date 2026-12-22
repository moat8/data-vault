import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pgModule from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { AesGcmCredentialCipher } from "../../src/modules/connections/credential-cipher.js";
import { AccountPlanService } from "../../src/modules/billing/access.service.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { createDatabaseHandle, type DatabaseHandle } from "../../src/platform/db/database.js";
import { MIGRATIONS_FOLDER, runMigrations } from "../../src/platform/db/migrate.js";
import { describeIntegration } from "../support/describe-integration.js";
import { requireDatabaseUrl } from "../support/integration-env.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, signInThroughGoogle, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

type Row = Record<string, unknown>;
type Journal = { entries: { idx: number; tag: string; when: number }[]; version: string; dialect: string };

// An ordinary stopped-worker update: genuine old journal -> migration command -> new-code reads.
// Only nonce schemas are touched; the current migration folder is never edited or copied back.
describeIntegration("the populated journaled billing upgrade", () => {
  const schema = `billing_upgrade_${randomUUID().replaceAll("-", "")}`;
  const ids = Object.fromEntries(["trial", "manual", "monthly", "yearly", "unresolved", "unrelated"].map((key) => [key, randomUUID()])) as Record<"trial" | "manual" | "monthly" | "yearly" | "unresolved" | "unrelated", string>;
  const connection = randomUUID(), vault = randomUUID(), device = randomUUID();
  const at = "2026-10-15T12:00:00.000Z", earlier = "2026-10-01T00:00:00.000Z";
  let admin: pgModule.Pool, handle: DatabaseHandle, temporary: string, journal: Journal;
  let api: TestApi | undefined, google: FakeGoogle | undefined;

  beforeAll(async () => {
    admin = new pgModule.Pool({connectionString: requireDatabaseUrl(), max: 1});
    await admin.query(`create schema "${schema}"`);
    handle = open();
    temporary = await mkdtemp(join(tmpdir(), "run_9d0a85ecb1f4-upgrade12-"));
    journal = JSON.parse(await readFile(join(MIGRATIONS_FOLDER, "meta/_journal.json"), "utf8")) as Journal;
  });
  afterAll(async () => {
    vi.useRealTimers();
    await api?.close();
    await google?.close();
    await handle?.close();
    await admin?.query(`drop schema if exists "${schema}" cascade`);
    await admin?.end();
    if (temporary) await rm(temporary, {recursive: true, force: true});
  });

  const open = () => createDatabaseHandle({connectionString: requireDatabaseUrl(), searchPath: schema, maxConnections: 1});
  const query = (text: string, values: unknown[] = []) => handle.pool.query(text, values);
  async function insert(table: string, row: Row) {
    const columns = Object.keys(row);
    await query(`insert into "${table}" (${columns.map((key) => `"${key}"`).join(",")}) values (${columns.map((_,index) => `$${index + 1}`).join(",")})`, Object.values(row));
  }
  async function prefix(last: number) {
    const folder = join(temporary, String(last));
    await mkdir(join(folder, "meta"), {recursive: true});
    const entries = journal.entries.filter((entry) => entry.idx <= last);
    for (const entry of entries) await cp(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
    await writeFile(join(folder, "meta/_journal.json"), JSON.stringify({...journal, entries}));
    await migrate(handle.db, {migrationsFolder: folder, migrationsSchema: schema});
  }
  const rows = async (table: string): Promise<Row[]> => (await query(`select to_jsonb(t) as value from "${table}" t order by to_jsonb(t)::text`)).rows.map((row: {value: Row}) => row.value);
  const count = async (table: string) => Number((await query(`select count(*) as count from "${table}"`)).rows[0]!.count);

  it("retires trials without resetting unrelated identities, settings, bytes or old billing rows, then repeats without change", async () => {
    await prefix(39);
    expect(await count("__drizzle_migrations")).toBe(40);
    const oldJournal = await rows("__drizzle_migrations");
    for (const [name,id] of Object.entries(ids)) await insert("accounts", {id, google_sub: `legacy-${name}`, email: `${name}@upgrade.example.test`, created_at: earlier, updated_at: at, analytics_objected_at: name === "unrelated" ? earlier : null});
    for (const owner of Object.values(ids).filter((id) => id !== ids.unrelated)) await insert("vaults", {id: randomUUID(), account_id: owner, created_at: earlier, updated_at: at});
    await insert("billing_activation", {id: 1, activated_at: earlier, duration_days: 14});
    await insert("platform_trials", {account_id: ids.trial, issued_at: "2026-10-14T00:00:00.000Z", expires_at: "2026-10-24T00:00:00.000Z", duration_days: 14, activation_id: 1});
    await insert("vaults", {id: vault, account_id: ids.unrelated, manifest_version: "73", last_pulse_at: at, last_refresh_at: earlier, last_refresh_error: "retained legacy diagnostic", created_at: earlier, updated_at: at});
    await insert("connections", {id: connection, vault_id: vault, source_type: "fixture", account_label: "Private fixture", path_name: "stable-path", config: {selection: {included: ["folder-a"]}}, state: "active", provider_account_id: "fixture-owner", connected_at: earlier, cursor: "opaque-cursor", last_full_read_at: earlier, last_read_at: at, granted_scopes: JSON.stringify(["fixture.read"]), cursor_reset: {reason: "selection widened", at: earlier}, notices: ["fixture-notice"], created_at: earlier, updated_at: at});
    const cipher = new AesGcmCredentialCipher("upgrade-fixture-key-not-a-real-secret");
    const encrypted = Buffer.from(await cipher.encrypt('{"accessToken":"synthetic-only"}', {connectionId: connection, purpose: "source-credential"}));
    await insert("credentials", {id: randomUUID(), connection_id: connection, kind: "apiKey", secret_encrypted: encrypted, expires_at: "2027-01-01T00:00:00.000Z", created_at: earlier, updated_at: at});
    await insert("devices", {id: device, vault_id: vault, name: "Existing desktop", token_sha256: "a".repeat(64), sources: JSON.stringify([connection]), file_filters: {[connection]: {include: ["parent", "child"], exclude: ["private"]}}, client_name: "Moat8 Data Vault", client_version: "1.0.0", platform: "darwin", ip: "192.0.2.10", last_seen_at: at, last_pulse_at: at, created_at: earlier, updated_at: at});
    const parent = randomUUID(), child = randomUUID();
    for (const [id,name] of [[parent,"parent"],[child,"child"]]) await insert("manifest_files", {id, vault_id: vault, connection_id: connection, source_type: "fixture", source_object_id: name, kind: "note", path: `fixture/${name}.md`, content_hash: name === "parent" ? "b".repeat(64) : "c".repeat(64), size_bytes: 123, source_version: `version-${name}`, created_at: earlier, updated_at: at});
    await insert("manifest_file_memberships", {parent_file_id: parent, child_file_id: child});
    await insert("buffer_objects", {id: randomUUID(), vault_id: vault, content_hash: "b".repeat(64), storage_key: `vaults/${vault}/objects/${"b".repeat(64)}`, size_bytes: 123, expires_at: "2026-11-01T00:00:00.000Z", created_at: earlier, updated_at: at});
    await insert("deliveries", {id: randomUUID(), vault_id: vault, device_id: device, manifest_version: "73", listed: 2, server_listed: 2, server_total: 2, written: 1, present: 0, missing: 1, failed: 0, too_large: 0, finished_at: at, received_at: at, created_at: earlier, updated_at: at});
    const operation = async (accountId: string, action: string, phase: string, result: Row, updatedAt = at) => {
      const id = randomUUID();
      await insert("billing_operations", {id, account_id: accountId, environment: "sandbox", action,
        request_hash: createHash("sha256").update(JSON.stringify({accountId, action, result})).digest("hex"), actor: "fixture-operator",
        reason: "Preserve audited historical basis", phase, revision: 7, lease_until: phase === "outcome_unknown" ? "2026-10-15T12:05:00.000Z" : null, correlation: randomUUID(),
        result, evidence: "fixture:legacy-upgrade", created_at: earlier, updated_at: updatedAt});
      await insert("billing_audit", {id: randomUUID(), operation_id: id, action, actor: "fixture-operator", reason: "Preserve audited historical basis", result: phase, evidence: "fixture:legacy-upgrade", created_at: updatedAt});
      return id;
    };
    const finite = randomUUID(), ended = randomUUID(), revoked = randomUUID();
    const finiteOperation = await operation(ids.manual, "grant", "succeeded", {grant_id: finite});
    const extendedOperation = await operation(ids.manual, "extend", "succeeded", {grant_id: finite, until: "2090-01-01T00:00:00.000Z"}, "2026-10-15T12:01:00.000Z");
    const endedOperation = await operation(ids.manual, "grant", "succeeded", {grant_id: ended});
    const revokedOperation = await operation(ids.manual, "grant", "succeeded", {grant_id: revoked});
    await operation(ids.manual, "revoke", "revoked", {grant_id: revoked}, "2026-10-15T12:02:00.000Z");
    for (const row of [
      {id: finite, starts_at: earlier, expires_at: "2090-01-01T00:00:00.000Z", revoked_at: null, operation_id: finiteOperation},
      {id: ended, starts_at: "2020-01-01T00:00:00.000Z", expires_at: "2021-01-01T00:00:00.000Z", revoked_at: null, operation_id: endedOperation},
      {id: revoked, starts_at: "2022-01-01T00:00:00.000Z", expires_at: "2023-01-01T00:00:00.000Z", revoked_at: "2022-06-01T00:00:00.000Z", operation_id: revokedOperation},
    ]) await insert("billing_manual_grants", {...row, account_id: ids.manual, indefinite: false});
    for (const owner of ["trial", "manual", "monthly", "yearly", "unresolved"] as const) await insert("billing_accounts", {
      account_id: ids[owner], generation: 9, reconciliation_requested: owner === "unresolved", reconciliation_cursor: owner === "unresolved" ? "subscriptions:page-2" : null,
      reconciled_at: owner === "unresolved" ? null : at,
    });
    const customers = new Map<string, {id: string; operation: string}>();
    for (const owner of ["monthly", "yearly", "unresolved"] as const) {
      const customer = `ctm_${owner}_fixture`, op = await operation(ids[owner], "checkout", owner === "unresolved" ? "outcome_unknown" : "succeeded", {customer_id: customer});
      await insert("billing_customers", {account_id: ids[owner], environment: "sandbox", customer_id: customer, operation_id: op, created_at: earlier});
      customers.set(ids[owner], {id: customer, operation: op});
    }
    const monthly = "sub_monthly_fixture", yearly = "sub_yearly_fixture", historical = "sub_ended_fixture";
    for (const row of [
      {id: monthly, account_id: ids.monthly, customer_id: customers.get(ids.monthly)!.id, status: "active", interval: "monthly", period_start: earlier, period_end: "2026-11-01T00:00:00.000Z", paid_until: "2026-11-01T00:00:00.000Z", confirmed_boundary: null, failure_anchor: null, grace_until: null, scheduled_action: null, scheduled_effective_at: null},
      {id: yearly, account_id: ids.yearly, customer_id: customers.get(ids.yearly)!.id, status: "past_due", interval: "yearly", period_start: "2025-10-14T00:00:00.000Z", period_end: "2026-10-14T00:00:00.000Z", paid_until: "2026-10-14T00:00:00.000Z", confirmed_boundary: "2026-10-14T00:00:00.000Z", failure_anchor: "2026-10-15T00:00:00.000Z", grace_until: "2026-10-17T00:00:00.000Z", scheduled_action: "cancel", scheduled_effective_at: "2026-10-16T00:00:00.000Z"},
      {id: historical, account_id: ids.monthly, customer_id: customers.get(ids.monthly)!.id, status: "canceled", interval: "yearly", period_start: "2020-01-01T00:00:00.000Z", period_end: "2021-01-01T00:00:00.000Z", paid_until: "2021-01-01T00:00:00.000Z", confirmed_boundary: null, failure_anchor: null, grace_until: null, scheduled_action: "cancel", scheduled_effective_at: "2021-01-01T00:00:00.000Z"},
    ]) await insert("billing_subscriptions", {...row, environment: "sandbox", originating_transaction_id: `txn_${row.id}`, unresolved: false, duplicate: false, revision: 11, provider_updated_at: at});
    for (const [owner,subscription,currency,consideration,payable,captured] of [
      ["monthly",monthly,"EUR","12345678901","12345678901","12345678901"],
      ["yearly",yearly,"JPY","987654321","987654321","0"],
      ["monthly",historical,"USD","10000","10000","10000"],
    ] as const) await insert("billing_payments", {
      id: `txn_${subscription}`, environment: "sandbox", account_id: ids[owner], customer_id: customers.get(ids[owner])!.id,
      subscription_id: subscription, origin: subscription === monthly ? "web" : "subscription_recurring", item_id: `txnitm_${subscription}`, price_id: owner === "monthly" ? "pri_month_fixture" : "pri_year_fixture", currency,
      consideration, payable, captured,
      period_start: subscription === historical ? "2020-01-01T00:00:00.000Z" : subscription === yearly ? "2026-10-14T00:00:00.000Z" : earlier,
      period_end: subscription === historical ? "2021-01-01T00:00:00.000Z" : subscription === yearly ? "2027-10-14T00:00:00.000Z" : "2026-11-01T00:00:00.000Z", eligible: subscription !== yearly,
      unresolved: subscription === yearly, adjustment_digest: `selected-adjustments:${subscription}`, provider_updated_at: at, revision: 13,
    });
    const checkoutId = randomUUID(), unknownCheckout = randomUUID();
    for (const row of [
      {id: checkoutId, account_id: ids.monthly, customer_id: customers.get(ids.monthly)!.id, operation_id: customers.get(ids.monthly)!.operation, transaction_id: `txn_${monthly}`, interval: "monthly", currency: "EUR", state: "completed"},
      {id: unknownCheckout, account_id: ids.unresolved, customer_id: customers.get(ids.unresolved)!.id, operation_id: customers.get(ids.unresolved)!.operation, transaction_id: "txn_unknown_fixture", interval: "yearly", currency: "GBP", state: "unknown"},
    ]) await insert("billing_checkouts", {...row, environment: "sandbox", price_id: "pri_fixture", product_id: "pro_fixture", created_at: earlier, updated_at: at});
    for (const [id,action,status,amount,tax,unresolved,item] of [
      ["adj_refund_fixture","refund","approved","499","89",false,`txnitm_${monthly}`],
      ["adj_credit_fixture","credit","pending_approval","123","20",true,null],
    ] as const) await insert("billing_adjustments", {id, environment: "sandbox", account_id: ids.monthly, transaction_id: `txn_${monthly}`,
      action, status, currency: "EUR", item_id: item, amount, tax, provider_updated_at: at, unresolved});
    await insert("billing_renewal_clocks", {environment: "sandbox", transaction_id: `txn_${yearly}`, subscription_id: yearly, account_id: ids.yearly,
      boundary: "2026-10-14T00:00:00.000Z", anchor: "2026-10-15T00:00:00.000Z", deadline: "2026-10-17T00:00:00.000Z", evidence: "fixture:original-B-A-deadline"});
    for (const [event,phase,conflict] of [["evt_pending_fixture","pending",false],["evt_conflict_fixture","conflict",true]] as const) await insert("billing_inbox", {
      event_id: event, environment: "sandbox", event_type: "transaction.updated", occurred_at: at, entity_id: "txn_unknown_fixture", customer_id: customers.get(ids.unresolved)!.id,
      digest: createHash("sha256").update(event).digest("hex"), phase, attempts: 3, retry_at: "2026-10-15T12:05:00.000Z", received_at: at, conflict,
    });
    await insert("retired_billing_identities", {environment: "sandbox", external_id: "ctm_retired_fixture", operation_id: customers.get(ids.unresolved)!.operation, retired_at: earlier});
    await insert("billing_catalog", {environment: "sandbox", product_id: "pro_fixture", monthly_price_id: "pri_month_fixture", yearly_price_id: "pri_year_fixture", currency: "EUR", validated_at: at, digest: "catalog-fixture-digest"});
    await insert("billing_request_budget", {id: randomUUID(), environment: "sandbox", started_at: at, lease_until: "2026-10-15T12:05:00.000Z", completed: false});
    const billingTables = ["billing_accounts", "billing_customers", "billing_operations", "billing_audit", "billing_inbox", "billing_renewal_clocks", "retired_billing_identities", "billing_catalog", "billing_request_budget"];
    const billingBefore = new Map(await Promise.all(billingTables.map(async (table) => [table, await rows(table)] as const)));
    const grantsBefore = await rows("billing_manual_grants"), subscriptionsBefore = await rows("billing_subscriptions"), paymentsBefore = await rows("billing_payments"), checkoutsBefore = await rows("billing_checkouts");
    const adjustmentsBefore = (await query("select id,provider_updated_at,action,status,currency,item_id,amount::text,tax::text,unresolved from billing_adjustments order by id")).rows;
    const unrelatedTables = ["accounts", "vaults", "connections", "credentials", "devices", "manifest_files", "manifest_file_memberships", "buffer_objects", "deliveries"];
    const before = new Map(await Promise.all(unrelatedTables.map(async (table) => [table, await rows(table)] as const)));

    await prefix(41);
    expect((await query("select table_name from information_schema.tables where table_schema=$1 and table_name in ('platform_trials','billing_activation')", [schema])).rows).toEqual([]);
    expect((await query("select count(*) as count from billing_manual_grants where account_id=$1", [ids.trial])).rows[0]!.count).toBe("0");
    expect((await query("select count(*) as count from billing_subscriptions where account_id=$1", [ids.trial])).rows[0]!.count).toBe("0");
    expect((await rows("connections"))[0]!.tariff_paused).toBe(false);
    expect(await count("__drizzle_migrations")).toBe(42);
    // Stop the old writer before the real update; only start current services after it commits.
    await handle.close();
    await runMigrations({connectionString: requireDatabaseUrl(), schema});
    handle = open();
    expect((await rows("__drizzle_migrations")).filter((row) => Number(row.id) <= 40)).toEqual(oldJournal);
    for (const [table,old] of before) {
      const keys = Object.keys(old[0]!);
      const preserved = (await rows(table)).map((row) => Object.fromEntries(keys.map((key) => [key,row[key]])));
      expect(preserved, table).toEqual(old);
    }
    expect((await query("select count(*) as count from account_subscriptions where account_id=$1", [ids.trial])).rows[0]!.count).toBe("0");
    expect(await count("account_subscriptions")).toBe(6);
    expect((await query("select count(*) as count from account_subscriptions where plan<>'pro' or indefinite")).rows[0]!.count).toBe("0");
    for (const [table,old] of billingBefore) {expect(old.length, table).toBeGreaterThan(0); expect(await rows(table), table).toEqual(old);}
    const manual = (await rows("account_subscriptions")).filter((row) => row.source === "manual");
    expect(manual.map((row) => Object.fromEntries(Object.keys(grantsBefore[0]!).map((key) => [key,row[key]])))).toEqual(grantsBefore);
    expect(manual.find((row) => row.id === finite)).toMatchObject({id: finite, plan: "pro", source: "manual", indefinite: false, operation_id: finiteOperation, last_operation_id: extendedOperation, created_at: "2026-10-01T00:00:00+00:00"});
    const subscriptionRows = await rows("billing_subscriptions");
    expect(subscriptionRows.map((row) => Object.fromEntries(Object.keys(subscriptionsBefore[0]!).map((key) => [key,row[key]])))).toEqual(subscriptionsBefore);
    expect((await query("select count(*) as count from billing_subscriptions p left join account_subscriptions s on s.id=p.common_subscription_id and s.account_id=p.account_id and s.source=p.source where s.id is null")).rows[0]!.count).toBe("0");
    expect((await query("select common_subscription_id from billing_subscriptions group by common_subscription_id having count(*)<>1")).rows).toEqual([]);
    expect((await query("select count(*) as count from account_subscriptions s left join billing_subscriptions p on p.common_subscription_id=s.id and p.account_id=s.account_id where s.source='paddle' and p.id is null")).rows[0]!.count).toBe("0");
    for (const row of subscriptionRows) {
      expect(row.source).toBe("paddle");
      expect(row.common_subscription_id).toMatch(/^[0-9a-f-]{36}$/);
      expect((await query("select id,account_id,plan,source,starts_at,expires_at,indefinite,operation_id,last_operation_id from account_subscriptions where id=$1", [row.common_subscription_id])).rows[0]).toMatchObject({
        id: row.common_subscription_id, account_id: row.account_id, plan: "pro", source: "paddle", indefinite: false,
        starts_at: new Date(String(row.period_start)), expires_at: new Date(String(row.period_end)), operation_id: customers.get(String(row.account_id))!.operation, last_operation_id: customers.get(String(row.account_id))!.operation,
      });
    }
    const currentPayments = await rows("billing_paddle_transactions");
    for (const old of paymentsBefore) {
      const current = currentPayments.find((row) => row.id === old.id)!;
      const preserved = Object.fromEntries(Object.keys(old).filter((key) => !["currency","consideration","payable","captured"].includes(key)).map((key) => [key,current[key]]));
      expect(preserved).toEqual(Object.fromEntries(Object.entries(old).filter(([key]) => !["currency","consideration","payable","captured"].includes(key))));
      const transaction = (await query("select id,account_id,source,subscription_id,currency,purchase_amount::text,payable_amount::text,collected_amount::text,outcome,collected_at from billing_transactions where id=$1", [current.common_transaction_id])).rows[0]!;
      expect(transaction).toMatchObject({id: current.common_transaction_id, account_id: old.account_id, source: "paddle", currency: old.currency,
        purchase_amount: String(old.consideration), payable_amount: String(old.payable), collected_amount: String(old.captured), outcome: "checking", collected_at: null,
        subscription_id: subscriptionRows.find((row) => row.id === old.subscription_id)!.common_subscription_id});
      expect(current).toMatchObject({source: "paddle", provider_status: "unknown", provider_created_at: null});
      const verification = current.verification as {transaction_currency: string; complete_at: string; adjustments: Row[]};
      expect(verification.transaction_currency).toBe(old.currency);
      expect(new Date(verification.complete_at).toISOString()).toBe(at);
      const selected = (old.id === `txn_${monthly}` ? adjustmentsBefore : []).map((row) => ({id: row.id, updated_at: new Date(row.provider_updated_at).toISOString(), action: row.action, status: row.status, currency: row.currency, item_id: row.item_id, amount: row.amount, tax: row.tax, unresolved: row.unresolved}));
      expect(verification.adjustments.map((row) => ({...row, updated_at: new Date(String(row.updated_at)).toISOString()}))).toEqual(selected);
    }
    const currentCheckouts = await rows("billing_checkouts");
    expect(currentCheckouts.map((row) => Object.fromEntries(Object.keys(checkoutsBefore[0]!).map((key) => [key,row[key]])))).toEqual(checkoutsBefore);
    expect(currentCheckouts.every((row) => row.offer === null && row.source === "paddle")).toBe(true);
    expect(currentCheckouts.find((row) => row.id === checkoutId)!.common_transaction_id).toBe(currentPayments.find((row) => row.id === `txn_${monthly}`)!.common_transaction_id);
    const unknownId = currentCheckouts.find((row) => row.id === unknownCheckout)!.common_transaction_id;
    expect((await query("select subscription_id,currency,purchase_amount,payable_amount,collected_amount,outcome,collected_at from billing_transactions where id=$1", [unknownId])).rows).toEqual([
      {subscription_id: null, currency: "GBP", purchase_amount: null, payable_amount: null, collected_amount: null, outcome: "checking", collected_at: null},
    ]);
    expect(await count("billing_transactions")).toBe(4);
    expect((await query("select common_transaction_id from billing_paddle_transactions group by common_transaction_id having count(*)<>1")).rows).toEqual([]);
    expect((await query("select count(*) as count from billing_paddle_transactions p left join billing_transactions t on t.id=p.common_transaction_id and t.account_id=p.account_id and t.source=p.source where t.id is null")).rows[0]!.count).toBe("0");
    expect((await query("select count(*) as count from billing_checkouts c left join billing_transactions t on t.id=c.common_transaction_id and t.account_id=c.account_id and t.source=c.source where t.id is null")).rows[0]!.count).toBe("0");
    expect((await query("select count(*) as count from billing_transactions t left join billing_paddle_transactions p on p.common_transaction_id=t.id left join billing_checkouts c on c.common_transaction_id=t.id where p.id is null and c.id is null")).rows[0]!.count).toBe("0");
    expect((await query("select table_name from information_schema.tables where table_schema=$1 and table_name in ('billing_manual_grants','billing_payments','billing_adjustments','platform_trials','billing_activation')", [schema])).rows).toEqual([]);
    expect((await rows("accounts")).every((row) => typeof row.plan_choice_completed_at === "string")).toBe(true);
    // The incompatible writer is gone, the update committed: now current code can start.
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({schema, googleUrl: google.url, env: {BILLING_ENABLED: "true"}});
    Object.assign(api.app.get(ConfigService).config.billing, {environment: "sandbox"});
    vi.useFakeTimers({toFake: ["Date"]});
    vi.setSystemTime(new Date(at));
    const plans = api.app.get(AccountPlanService);
    expect(await plans.summary(ids.trial)).toMatchObject({plan: "free", connection_limit: 3, effective_until: null});
    expect(await plans.summary(ids.unresolved)).toMatchObject({plan: "free", effective_until: null});
    expect(await plans.summary(ids.manual)).toMatchObject({plan: "pro", effective_until: "2090-01-01T00:00:00.000Z"});
    expect(await plans.summary(ids.monthly)).toMatchObject({plan: "pro", effective_until: "2026-11-01T00:00:00.000Z"});
    expect(await plans.summary(ids.yearly)).toMatchObject({plan: "pro", effective_until: "2026-10-16T00:00:00.000Z", next_change_at: "2026-10-16T00:00:00.000Z"});
    vi.useRealTimers();
    await signInThroughGoogle({api, google, identity: {sub: randomUUID(), email: "new@upgrade.example.test"}});
    expect((await query("select plan_choice_completed_at from accounts where email='new@upgrade.example.test'")).rows).toEqual([{plan_choice_completed_at: null}]);
    expect((await rows("buffer_objects"))[0]!.recovery_pending).toBe(false);
    expect(await count("push_registration_attempts")).toBe(0);
    expect(await count("connection_quota_selections")).toBe(0);
    expect(Buffer.from((await query("select secret_encrypted from credentials")).rows[0]!.secret_encrypted)).toEqual(encrypted);
    // These are actual database refusals, not catalog-only checks; failed statements are atomic.
    await expect(query("update billing_subscriptions set account_id=$1 where id=$2", [ids.unrelated, monthly])).rejects.toMatchObject({code: "23503", constraint: "billing_subscription_owned_common_fk"});
    await expect(query("update billing_subscriptions set common_subscription_id=$1 where id=$2", [finite, monthly])).rejects.toMatchObject({code: "23503", constraint: "billing_subscription_owned_common_fk"});
    await expect(query("update billing_paddle_transactions set account_id=$1 where id=$2", [ids.unrelated, `txn_${monthly}`])).rejects.toMatchObject({code: "23503", constraint: "billing_paddle_transaction_owned_common_fk"});
    await expect(query("update billing_checkouts set account_id=$1 where id=$2", [ids.unrelated, checkoutId])).rejects.toMatchObject({code: "23503", constraint: "billing_checkout_owned_transaction_fk"});
    await expect(query("update billing_transactions set subscription_id=$1 where id=$2", [finite, currentPayments.find((row) => row.id === `txn_${monthly}`)!.common_transaction_id])).rejects.toMatchObject({code: "23503", constraint: "billing_transaction_owned_subscription_fk"});
    await expect(query("update billing_subscriptions set id=$1 where id=$2", [monthly, historical])).rejects.toMatchObject({code: "23505", constraint: "billing_subscription_external_key"});
    await expect(query("update billing_customers set customer_id=$1 where account_id=$2", [customers.get(ids.monthly)!.id, ids.yearly])).rejects.toMatchObject({code: "23505", constraint: "billing_customer_external_key"});
    await expect(query("update billing_paddle_transactions set id=$1 where id=$2", [`txn_${monthly}`, `txn_${yearly}`])).rejects.toMatchObject({code: "23505", constraint: "billing_paddle_transaction_external_key"});
    for (const [table,column] of [["billing_customers","operation_id"],["billing_checkouts","operation_id"],["billing_audit","operation_id"],["retired_billing_identities","operation_id"]]) {
      expect((await query(`select count(*) as count from ${table} r left join billing_operations o on o.id=r.${column} where o.id is null`)).rows[0]!.count, table).toBe("0");
    }
    expect((await query("select count(*) as count from billing_renewal_clocks r left join billing_subscriptions s on s.id=r.subscription_id and s.environment=r.environment and s.account_id=r.account_id left join billing_paddle_transactions p on p.id=r.transaction_id and p.environment=r.environment and p.account_id=r.account_id where s.id is null or p.id is null")).rows[0]!.count).toBe("0");
    const currentTables = [...unrelatedTables, ...billingTables, "account_subscriptions", "billing_subscriptions", "billing_paddle_transactions", "billing_checkouts", "billing_transactions", "__drizzle_migrations"];
    const first = await Promise.all(currentTables.map(rows));
    await api.close(); api = undefined;
    await google.close(); google = undefined;
    await handle.close();
    await runMigrations({connectionString: requireDatabaseUrl(), schema});
    handle = open();
    expect(await Promise.all(currentTables.map(rows))).toEqual(first);
    expect(await count("__drizzle_migrations")).toBe(journal.entries.length);
  });
});
