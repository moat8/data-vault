import { expect, it } from "vitest";
import { AccountsRepository } from "../../src/modules/identity/unscoped/accounts.repository.js";
import { isUuid } from "../../src/platform/db/uuid.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

/**
 * *"An integration test creates an account through the repository and reads it back, against real
 * Postgres"*. No mock, no in-memory double: the schema this runs in was
 * built by the real `migrate` command [`support/template-schema.ts`], and the repository holds
 * the real Drizzle handle.
 *
 * **No account is seeded**. Every row below is created by the same
 * repository method L1's Google callback will call — there is no fixture path into this table
 * that production does not also use.
 */
describeIntegration("accounts repository against real Postgres", () => {
  const schema = useIntegrationSchema();

  const googleSub = (suffix: string): string => `google-sub-${suffix}`;

  it("creates an account and reads it back by id", async () => {
    const repo = new AccountsRepository(schema.db);

    const created = await repo.create({ googleSub: googleSub("read-back"), email: "person@example.com", tipsOptedOut: false });
    const found = await repo.findById(created.id);

    expect(isUuid(created.id)).toBe(true);
    expect(found).toEqual(created);
    expect(found?.email).toBe("person@example.com");
  });

  it("finds an account by its google_sub — the sign-in lookup", async () => {
    const repo = new AccountsRepository(schema.db);
    const created = await repo.create({ googleSub: googleSub("lookup"), email: "person@example.com", tipsOptedOut: false });

    expect(await repo.findByGoogleSub(googleSub("lookup"))).toEqual(created);
    expect(await repo.findByGoogleSub(googleSub("never-signed-in"))).toBeUndefined();
  });

  it("refuses a second account for the same google_sub", async () => {
    // The unique index is policy, not performance: it is what makes a second sign-in find the
    // existing Account rather than fork the identity.
    const repo = new AccountsRepository(schema.db);
    await repo.create({ googleSub: googleSub("returning"), email: "person@example.com", tipsOptedOut: false });

    const duplicate = await repo
      .create({ googleSub: googleSub("returning"), email: "person@example.com", tipsOptedOut: false })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(duplicate).toBeInstanceOf(Error);
    // Drizzle wraps the driver error ("Failed query: insert into …") and keeps the original as
    // `cause`; the unique violation is only legible there.
    expect(String((duplicate as { cause?: unknown }).cause)).toMatch(/duplicate key value violates unique constraint/);
  });

  it("stamps created_at and updated_at, and moves updated_at on write", async () => {
    const repo = new AccountsRepository(schema.db);
    const created = await repo.create({ googleSub: googleSub("timestamps"), email: "before@example.com", tipsOptedOut: false });

    expect(created.createdAt).toBeInstanceOf(Date);
    expect(created.updatedAt).toBeInstanceOf(Date);

    const beforeUpdate = Date.now();
    const updated = await repo.updateEmail(created.id, "after@example.com");

    expect(updated?.email).toBe("after@example.com");
    // Application-maintained, not a trigger: stamped by this
    // process's clock, so it is compared with that clock — the insert's value is the database's
    // `now()`, and the two clocks need not agree to the millisecond.
    expect(updated?.updatedAt.getTime()).toBeGreaterThanOrEqual(beforeUpdate);
    expect(updated?.createdAt.getTime()).toBe(created.createdAt.getTime());
  });

  it("stamps tips_opted_out_at at creation when the sign-up choice opted out, and leaves it null otherwise", async () => {
    // The opt-out is recorded as a time, the Account's creation time; no opt-out is null.
    const repo = new AccountsRepository(schema.db);

    const optedOut = await repo.create({ googleSub: googleSub("tips-out"), email: "out@example.com", tipsOptedOut: true });
    const optedIn = await repo.create({ googleSub: googleSub("tips-in"), email: "in@example.com", tipsOptedOut: false });

    expect(optedOut.tipsOptedOutAt).toBeInstanceOf(Date);
    expect(optedOut.tipsOptedOutAt?.getTime()).toBe(optedOut.createdAt.getTime());
    expect((await repo.findById(optedOut.id))?.tipsOptedOutAt).toEqual(optedOut.tipsOptedOutAt);
    expect(optedIn.tipsOptedOutAt).toBeNull();
    expect((await repo.findById(optedIn.id))?.tipsOptedOutAt).toBeNull();
  });

  it("returns undefined rather than throwing for an id that does not exist", async () => {
    const repo = new AccountsRepository(schema.db);

    expect(await repo.findById("00000000-0000-7000-8000-000000000000")).toBeUndefined();
  });

  it("has the columns the migration declares, and no soft-delete column", async () => {
    const { rows } = await schema.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `select column_name, data_type, is_nullable from information_schema.columns
       where table_schema = current_schema() and table_name = 'accounts' order by ordinal_position`,
    );

    expect(rows.map((row) => row.column_name)).toEqual([
      "id",
      "google_sub",
      "email",
      "created_at",
      "updated_at",
      "analytics_objected_at",
      "plan_choice_completed_at",
      "tips_opted_out_at",
    ]);
    // **`google_sub` is the one nullable column, and it is a decision**: an Account created by an
    // emailed sign-in link has never met Google and has no subject id to record. Asserted as a list
    // rather than as "all NOT NULL" so that a *second* nullable column is still a red test — the
    // property this line has always been about is that nullability is deliberate, not that there is
    // none of it.
    // **`analytics_objected_at` is the second, and it is a decision too**: `null` is "has not objected", the
    // state of every Account until its person says otherwise.
    // **`tips_opted_out_at` is a decision in the same shape**: `null` is "has not opted out of tips and offers".
    expect(rows.filter((row) => row.is_nullable === "YES").map((row) => row.column_name)).toEqual([
      "google_sub",
      "analytics_objected_at",
      "plan_choice_completed_at",
      "tips_opted_out_at",
    ]);
    expect(rows.filter((row) => row.column_name.endsWith("_at")).map((row) => row.data_type)).toEqual([
      "timestamp with time zone",
      "timestamp with time zone",
      "timestamp with time zone",
      "timestamp with time zone",
      "timestamp with time zone",
    ]);
  });
});
