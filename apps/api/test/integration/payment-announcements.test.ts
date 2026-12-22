import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { PaymentAnnouncementsService } from "../../src/modules/billing/payment-announcements.service.js";
import type { LoopsService } from "../../src/modules/identity/loops.service.js";
import type { DatabaseService } from "../../src/platform/db/database.module.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

/**
 * **The Pro-active notice (`LoopsService.subscriptionStarted`) reaches Loops once per Account — at its
 * first trial or collected payment — from committed rows only**. Loops is stood in for; the rows are real.
 */
describeIntegration("subscription start announcements", () => {
  const schema = useIntegrationSchema();
  const NOW = new Date("2026-10-21T12:00:00Z");
  const MINUTE_AGO = new Date(NOW.getTime() - 60_000);
  const TWO_DAYS_AGO = new Date(NOW.getTime() - 2 * 24 * 60 * 60 * 1000);
  const LIMIT = { limit: 500 };

  function loops(configured = true, answers: boolean[] = [true]) {
    let call = 0;
    const subscriptionStarted = vi.fn(async () => answers[Math.min(call++, answers.length - 1)]!);
    return { service: { isConfigured: configured, subscriptionStarted } as unknown as LoopsService, subscriptionStarted };
  }

  const sweeper = (fake: LoopsService) =>
    new PaymentAnnouncementsService({ db: schema.db } as unknown as DatabaseService, fake);

  /** A trial is `trial` with nothing collected; anything else defaults to a collected payment. */
  async function transaction(fields: {
    outcome?: string;
    collected?: number;
    collectedAt?: Date | null;
    createdAt?: Date;
    accountId?: string;
    announcedAt?: Date;
  }) {
    const accountId = fields.accountId ?? randomUUID();
    const email = `${accountId}@example.test`;
    const id = randomUUID();
    const trial = fields.outcome === "trial";
    if (!fields.accountId) await schema.query("insert into accounts (id, email) values ($1, $2)", [accountId, email]);
    await schema.query(
      "insert into billing_transactions (id, account_id, currency, outcome, collected_amount, collected_at, created_at, loops_announced_at) values ($1, $2, 'USD', $3, $4, $5, $6, $7)",
      [
        id,
        accountId,
        fields.outcome ?? "paid",
        fields.collected ?? (trial ? 0 : 9900),
        fields.collectedAt === undefined ? (trial ? null : MINUTE_AGO) : fields.collectedAt,
        fields.createdAt ?? MINUTE_AGO,
        fields.announcedAt ?? null,
      ],
    );
    return { id, accountId, email };
  }

  const stamp = async (id: string) =>
    (await schema.query<{ at: Date | null }>("select loops_announced_at as at from billing_transactions where id = $1", [id])).rows[0]!.at;

  const clear = () => schema.query("delete from billing_transactions");

  it("announces a trial start once, and stamps it", async () => {
    await clear();
    const trial = await transaction({ outcome: "trial" });
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ collected: 1, failed: 0 });
    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ collected: 0, failed: 0 });

    expect(fake.subscriptionStarted.mock.calls).toEqual([[{ accountId: trial.accountId, email: trial.email }]]);
    expect(await stamp(trial.id)).toEqual(NOW);
  });

  it("announces a first collected payment once when there was no trial", async () => {
    await clear();
    const paid = await transaction({});
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ collected: 1, failed: 0 });

    expect(fake.subscriptionStarted.mock.calls).toEqual([[{ accountId: paid.accountId, email: paid.email }]]);
  });

  it("stamps the charge that ends a trial without a word", async () => {
    await clear();
    const trial = await transaction({ outcome: "trial" });
    const fake = loops();
    await sweeper(fake.service).sweep(NOW, LIMIT);
    const charge = await transaction({ accountId: trial.accountId });

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ collected: 0, failed: 0 });

    expect(fake.subscriptionStarted).toHaveBeenCalledTimes(1);
    expect(await stamp(charge.id)).toEqual(NOW);
  });

  it("stamps a renewal without a word once the first payment was announced", async () => {
    await clear();
    const first = await transaction({});
    const fake = loops();
    await sweeper(fake.service).sweep(NOW, LIMIT);
    const renewal = await transaction({ accountId: first.accountId });

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ collected: 0, failed: 0 });

    expect(fake.subscriptionStarted).toHaveBeenCalledTimes(1);
    expect(await stamp(renewal.id)).toEqual(NOW);
  });

  it("never welcomes a customer whose earlier payment was grandfathered by 0052", async () => {
    await clear();
    const earlier = await transaction({ collectedAt: new Date("2026-09-01T00:00:00Z"), announcedAt: new Date("2026-10-21T00:00:00Z") });
    const renewal = await transaction({ accountId: earlier.accountId });
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ collected: 0, failed: 0 });

    expect(fake.subscriptionStarted).not.toHaveBeenCalled();
    expect(await stamp(renewal.id)).toEqual(NOW);
  });

  it("says nothing about a failed, a pending or a zero-value payment", async () => {
    await clear();
    const failed = await transaction({ outcome: "failed", collected: 0, collectedAt: null });
    const pending = await transaction({ outcome: "pending", collected: 0, collectedAt: null });
    const zero = await transaction({ collected: 0 });
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ collected: 0, failed: 0 });

    expect(fake.subscriptionStarted).not.toHaveBeenCalled();
    for (const row of [failed, pending, zero]) expect(await stamp(row.id)).toBeNull();
  });

  it("keeps a start owed while Loops refuses, and sends it on the next run", async () => {
    await clear();
    const trial = await transaction({ outcome: "trial" });
    const fake = loops(true, [false, true]);

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ collected: 0, failed: 1 });
    expect(await stamp(trial.id)).toBeNull();
    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ collected: 1, failed: 0 });

    expect(fake.subscriptionStarted).toHaveBeenCalledTimes(2);
    expect(await stamp(trial.id)).toEqual(NOW);
  });

  it("stamps a stale trial and a stale payment without a word", async () => {
    await clear();
    const oldTrial = await transaction({ outcome: "trial", createdAt: TWO_DAYS_AGO });
    const oldPayment = await transaction({ collectedAt: TWO_DAYS_AGO, createdAt: TWO_DAYS_AGO });
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ collected: 0, failed: 0 });

    expect(fake.subscriptionStarted).not.toHaveBeenCalled();
    expect(await stamp(oldTrial.id)).toEqual(NOW);
    expect(await stamp(oldPayment.id)).toEqual(NOW);
  });

  it("stamps without a word while no key is configured, so switching Loops on mails nobody about the past", async () => {
    await clear();
    const trial = await transaction({ outcome: "trial" });
    const fake = loops(false);

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ collected: 0, failed: 0 });

    expect(fake.subscriptionStarted).not.toHaveBeenCalled();
    expect(await stamp(trial.id)).toEqual(NOW);
  });
});
