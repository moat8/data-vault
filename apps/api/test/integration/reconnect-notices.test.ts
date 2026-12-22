import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { LoopsService } from "../../src/modules/identity/loops.service.js";
import { ReconnectNotices } from "../../src/modules/identity/reconnect-notices.service.js";
import type { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import type { DatabaseService } from "../../src/platform/db/database.module.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

/**
 * **A Connection that moves to `needs_reconnect` emails its Account "A source needs to be
 * reconnected" — once per break, never a reminder, and not again within 24 hours of the last one**. Loops is stood in for; the rows — Accounts, Vaults, Connections and
 * `account_email_notices` — are real, and so is `markNeedsReconnect`.
 */
describeIntegration("reconnect notices", () => {
  const schema = useIntegrationSchema();
  const NOW = new Date("2026-10-21T12:00:00Z");
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  const at = (ms: number) => new Date(NOW.getTime() + ms);

  /** One answer per notice, in order; the last one repeats. `onCall` runs while Loops "answers". */
  function loops(answers: boolean[] = [true], onCall?: () => Promise<void>, configured = true) {
    let call = 0;
    const notice = vi.fn(async (_kind: string, _to: { accountId: string; email: string; now: Date }) => {
      const index = call++;
      await onCall?.();
      return answers[Math.min(index, answers.length - 1)]!;
    });
    return { service: { isConfigured: configured, notice } as unknown as LoopsService, notice };
  }

  /** Read when a test runs, not when the suite is collected: the schema exists from `beforeAll` on. */
  const database = () => ({ db: schema.db }) as unknown as DatabaseService;

  interface Owner {
    readonly id: string;
    readonly email: string;
    readonly vaultId: string;
    readonly scope: VaultScope;
  }

  async function owner(fields: { optedOut?: boolean } = {}): Promise<Owner> {
    const id = randomUUID();
    const email = `${id}@example.test`;
    const vaultId = randomUUID();
    await schema.query("insert into accounts (id, email, tips_opted_out_at) values ($1, $2, $3)", [
      id,
      email,
      fields.optedOut ? at(-30 * DAY) : null,
    ]);
    await schema.query("insert into vaults (id, account_id) values ($1, $2)", [vaultId, id]);
    return { id, email, vaultId, scope: vaultScopeForTest(vaultId) };
  }

  async function connection(of: Owner, state = "active"): Promise<string> {
    const id = randomUUID();
    await schema.query(
      "insert into connections (id, vault_id, source_type, config, state, connected_at) values ($1, $2, 'fixture', '{}', $3, now())",
      [id, of.vaultId, state],
    );
    return id;
  }

  /** The reconnect a person does from the dashboard, as far as the state goes. */
  const repair = (connectionId: string) => schema.query("update connections set state = 'active' where id = $1", [connectionId]);

  /**
   * `markNeedsReconnect` over the real rows, with the real `ReconnectNotices` behind it. It reads
   * nothing but the database, the analytics sender and the notices, so the rest is left out. Every
   * notice it starts is kept, so a test can wait for the fire-and-forget to settle.
   */
  function lifecycle(fake: LoopsService) {
    const notices = new ReconnectNotices(database(), fake);
    const started: Promise<void>[] = [];
    const real = notices.connectionNeedsReconnect.bind(notices);
    const notified = vi.spyOn(notices, "connectionNeedsReconnect").mockImplementation((scope, now) => {
      const pending = real(scope, now);
      started.push(pending);
      return pending;
    });
    const analytics = { capture: vi.fn() } as unknown as AnalyticsService;
    const unused = {} as never;
    const service = new ConnectionLifecycleService(database(), unused, unused, unused, analytics, unused, unused, unused, notices);
    return { service, notified, settled: () => Promise.all(started) };
  }

  const rows = async (of: Owner) =>
    (
      await schema.query<{ kind: string; sent_at: Date }>(
        "select kind, sent_at from account_email_notices where account_id = $1 order by kind",
        [of.id],
      )
    ).rows;

  const to = (of: Owner, now: unknown) => ["reconnect", { accountId: of.id, email: of.email, now }];

  it("sends one reconnect notice on the transition", async () => {
    const person = await owner();
    const id = await connection(person);
    const fake = loops();
    const { service, settled } = lifecycle(fake.service);

    const moved = await service.markNeedsReconnect(person.scope, id, "invalid_grant", false);
    await settled();

    expect(moved.state).toBe("needs_reconnect");
    expect(fake.notice.mock.calls).toEqual([to(person, expect.any(Date))]);
    const sentAt = fake.notice.mock.calls[0]![1].now;
    expect(await rows(person)).toEqual([{ kind: "reconnect_needed", sent_at: sentAt }]);
  });

  it("flapping within 24 h sends one", async () => {
    const person = await owner();
    const id = await connection(person);
    const fake = loops();
    const { service, notified, settled } = lifecycle(fake.service);

    await service.markNeedsReconnect(person.scope, id, "invalid_grant", false);
    await settled();
    await repair(id);
    await service.markNeedsReconnect(person.scope, id, "invalid_grant", false);
    await settled();
    await repair(id);
    await service.markNeedsReconnect(person.scope, id, "invalid_grant", false);
    await settled();

    // Three breaks, each a transition the notices were told of — and one mail.
    expect(notified).toHaveBeenCalledTimes(3);
    expect(fake.notice).toHaveBeenCalledTimes(1);
    expect(await rows(person)).toHaveLength(1);
  });

  it("after 24 h a new break notifies again", async () => {
    const person = await owner();
    const fake = loops();
    const notices = new ReconnectNotices(database(), fake.service);

    await notices.connectionNeedsReconnect(person.scope, NOW);
    await notices.connectionNeedsReconnect(person.scope, at(DAY - 1));
    await notices.connectionNeedsReconnect(person.scope, at(DAY));

    expect(fake.notice.mock.calls).toEqual([to(person, NOW), to(person, at(DAY))]);
    // The row is the latest send, which is what the next break's 24 hours count from.
    expect(await rows(person)).toEqual([{ kind: "reconnect_needed", sent_at: at(DAY) }]);
  });

  it("after 24 h a new break of a repaired connection notifies again", async () => {
    const person = await owner();
    const id = await connection(person);
    const fake = loops();
    const { service, settled } = lifecycle(fake.service);
    await schema.query("insert into account_email_notices (account_id, kind, sent_at) values ($1, 'reconnect_needed', $2)", [
      person.id,
      new Date(Date.now() - DAY - HOUR),
    ]);

    await service.markNeedsReconnect(person.scope, id, "invalid_grant", false);
    await settled();

    expect(fake.notice).toHaveBeenCalledTimes(1);
    const [notice] = await rows(person);
    expect(notice!.sent_at.getTime()).toBeGreaterThan(Date.now() - HOUR);
  });

  it("Loops failure leaves no row so the next break retries", async () => {
    const person = await owner();
    const fake = loops([false, true]);
    const notices = new ReconnectNotices(database(), fake.service);

    await notices.connectionNeedsReconnect(person.scope, NOW);
    expect(await rows(person)).toEqual([]);

    await notices.connectionNeedsReconnect(person.scope, at(HOUR));
    expect(fake.notice.mock.calls).toEqual([to(person, NOW), to(person, at(HOUR))]);
    expect(await rows(person)).toEqual([{ kind: "reconnect_needed", sent_at: at(HOUR) }]);
  });

  it("markNeedsReconnect on an already broken connection sends nothing", async () => {
    const person = await owner();
    const id = await connection(person, "needs_reconnect");
    const fake = loops();
    const { service, notified, settled } = lifecycle(fake.service);

    const current = await service.markNeedsReconnect(person.scope, id, "invalid_grant", false);
    await settled();

    expect(current.state).toBe("needs_reconnect");
    expect(notified).not.toHaveBeenCalled();
    expect(fake.notice).not.toHaveBeenCalled();
    expect(await rows(person)).toEqual([]);
  });

  it("an opted-out account still gets the reconnect notice", async () => {
    const person = await owner({ optedOut: true });
    const fake = loops();
    const notices = new ReconnectNotices(database(), fake.service);

    await notices.connectionNeedsReconnect(person.scope, NOW);

    expect(fake.notice.mock.calls).toEqual([to(person, NOW)]);
    expect(await rows(person)).toEqual([{ kind: "reconnect_needed", sent_at: NOW }]);
  });

  it("a deleted account mid-flight sends nothing and does not throw", async () => {
    const person = await owner();
    const fake = loops();
    const notices = new ReconnectNotices(database(), fake.service);
    // Gone between the move and the notice that follows it, Vault and all.
    await schema.query("delete from accounts where id = $1", [person.id]);

    await expect(notices.connectionNeedsReconnect(person.scope, NOW)).resolves.toBeUndefined();

    expect(fake.notice).not.toHaveBeenCalled();
    expect(await rows(person)).toEqual([]);
  });

  it("an account deleted while Loops answers gets no row and does not throw", async () => {
    const person = await owner();
    const fake = loops([true], async () => {
      await schema.query("delete from accounts where id = $1", [person.id]);
    });
    const notices = new ReconnectNotices(database(), fake.service);

    await expect(notices.connectionNeedsReconnect(person.scope, NOW)).resolves.toBeUndefined();

    expect(fake.notice).toHaveBeenCalledTimes(1);
    expect(await rows(person)).toEqual([]);
  });

  it("a database that fails is a log line, never a rejection", async () => {
    const person = await owner();
    const fake = loops();
    const broken = {
      get db(): never {
        throw new Error("the pool is closed");
      },
    } as unknown as DatabaseService;

    await expect(new ReconnectNotices(broken, fake.service).connectionNeedsReconnect(person.scope, NOW)).resolves.toBeUndefined();
    expect(fake.notice).not.toHaveBeenCalled();
  });

  it("without a Loops key nothing is read and nothing is sent", async () => {
    const person = await owner();
    const fake = loops([true], undefined, false);
    let touched = false;
    const watched = {
      get db() {
        touched = true;
        return schema.db;
      },
    } as unknown as DatabaseService;

    await new ReconnectNotices(watched, fake.service).connectionNeedsReconnect(person.scope, NOW);

    expect(touched).toBe(false);
    expect(fake.notice).not.toHaveBeenCalled();
    expect(await rows(person)).toEqual([]);
  });
});
