import { createHmac, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { QueueService } from "../../src/platform/queue/queue.module.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { bootApi, type TestApi } from "../support/sign-in.js";

const secret = "local-platform-ingress-secret";
const customerId = `ctm_${"c".repeat(26)}`;
const eventId = `evt_${"e".repeat(26)}`;
const event = { event_id: eventId, event_type: "transaction.completed", occurred_at: "2026-10-11T00:00:00Z", data: { id: `txn_${"t".repeat(26)}`, customer_id: customerId, email: "private@example.com", card: "private-card-data", custom_data: { untrusted: "private-metadata" } } };

describeIntegration("durable raw billing receipt", () => {
  const schema = useIntegrationSchema();
  let api: TestApi;
  beforeAll(async () => {
    api = await bootApi({ schema: schema.name, env: {BILLING_ENABLED: "true"} });
    Object.assign(api.app.get(ConfigService).config.billing, { environment: "sandbox", webhookSecret: secret });
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => { await api?.close(); });
  const send = async (body: string, key = secret) => {
    const ts = Math.floor(Date.now() / 1000);
    const hash = createHmac("sha256", key).update(`${ts}:`).update(body).digest("hex");
    return fetch(`${api.baseUrl}/api/billing/paddle/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "Paddle-Signature": `ts=${ts};h1=${hash}` }, body });
  };
  it("commits only whitelisted facts before acknowledgement and flags conflicting duplicate bytes", async () => {
    const bytes = JSON.stringify(event);
    expect((await send(bytes)).status).toBe(200);
    expect((await send(bytes)).status).toBe(200);
    const first = await schema.query("select * from billing_inbox");
    expect(first.rows).toHaveLength(1);
    expect(first.rows[0]).toMatchObject({ event_id: eventId, phase: "quarantined", conflict: false });
    expect(JSON.stringify(first.rows)).not.toMatch(/private@example|private-card|private-metadata/);
    expect((await send(`${bytes} `)).status).toBe(200);
    expect((await schema.query("select conflict from billing_inbox")).rows).toEqual([{ conflict: true }]);
  });
  it("refuses malformed, wrong-lane and oversized requests without recording receipt", async () => {
    expect((await send("{")).status).toBe(400);
    expect((await send(JSON.stringify(event), "simulator-secret")).status).toBe(401);
    expect((await send(JSON.stringify({ ...event, padding: "x".repeat(1024 * 1024) }))).status).toBe(413);
    expect((await schema.query("select * from billing_inbox")).rows).toEqual([]);
  });
  it("returns retryable failure if durable receipt cannot commit", async () => {
    vi.spyOn(api.app.get(DatabaseService).db, "transaction").mockRejectedValueOnce(new Error("local DB receipt fault"));
    expect((await send(JSON.stringify(event))).status).toBe(503);
    expect((await schema.query("select * from billing_inbox")).rows).toEqual([]);
  });
  it("acknowledges committed receipt even when Redis enqueue fails", async () => {
    const accountId = randomUUID();
    await schema.query("insert into accounts (id, email, created_at) values ($1, $2, now())", [accountId, "ingress@example.com"]);
    await schema.query("insert into billing_customers (account_id, environment, customer_id, operation_id) values ($1, 'sandbox', $2, $3)", [accountId, customerId, randomUUID()]);
    vi.spyOn(api.app.get(QueueService).queue("billing"), "add").mockRejectedValueOnce(new Error("local Redis enqueue fault"));
    expect((await send(JSON.stringify(event))).status).toBe(200);
    expect((await schema.query("select phase from billing_inbox")).rows).toEqual([{ phase: "pending" }]);
    expect((await schema.query("select reconciliation_requested, generation from billing_accounts where account_id=$1", [accountId])).rows).toEqual([{ reconciliation_requested: true, generation: 1 }]);
  });
});
