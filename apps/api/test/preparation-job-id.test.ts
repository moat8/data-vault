import { describe, expect, it } from "vitest";
import { unitKeyOf } from "../src/modules/vault/preparation-queue.js";
import { connectionReadJobId, preparationJobId, vaultRefreshJobId } from "../src/modules/vault/refresh-jobs.js";
import { QUEUE_NAMES } from "../src/platform/queue/queue-names.js";

/**
 * **A preparation's job id**. BullMQ refuses a custom id
 * holding a `:` unless it splits into exactly three parts, and every Slack and Telegram day's object id
 * has one — so the unit key is escaped on its way into the id. The real queue's answer to such an id is
 * `integration/device-reads.test.ts`'s; this file holds the escape's own two promises.
 */

const VAULT = "01920000-0000-7000-8000-000000000033";
const idOf = (sourceObjectId: string): string =>
  preparationJobId(
    VAULT,
    unitKeyOf({ connectionId: "01920000-0000-7000-8000-0000000000c1", sourceType: "slack", sourceObjectId, kind: "slackDay" }),
  );

describe("a preparation's job id", () => {
  it("never holds a colon, and a colon-free unit key keeps the id it always had", () => {
    for (const id of ["C0123:2026-03-04", "a:b:c", "a:b:c:d", "1001234567890:2026-03-04"]) {
      expect(idOf(id), id).not.toContain(":");
    }
    expect(idOf("1AbCdEfGh")).toBe(
      `prepare ${VAULT} 01920000-0000-7000-8000-0000000000c1 slack slackDay 1AbCdEfGh`,
    );
  });

  it("keys by kind, so a Device missing both files of one object gets two jobs [postgres-connector spec §10.6, §17 C45]", () => {
    const unit = { connectionId: "01920000-0000-7000-8000-0000000000c1", sourceType: "postgres", sourceObjectId: "public.orders" };
    const rows = preparationJobId(VAULT, unitKeyOf({ ...unit, kind: "postgresRows" }));
    const summary = preparationJobId(VAULT, unitKeyOf({ ...unit, kind: "postgresSummary" }));
    expect(rows).not.toBe(summary);
    // One kind asked twice is still one job.
    expect(preparationJobId(VAULT, unitKeyOf({ ...unit, kind: "postgresRows" }))).toBe(rows);
  });

  it("keeps an id holding a space apart from a kind", () => {
    const unit = { connectionId: "c", sourceType: "postgres" };
    expect(unitKeyOf({ ...unit, sourceObjectId: "a b", kind: "c" })).not.toBe(unitKeyOf({ ...unit, sourceObjectId: "a", kind: "b c" }));
  });

  it("escapes % first, so no two units share an id", () => {
    // Without escaping `%`, `a:b` and a provider id that already reads `a%3Ab` would meet.
    expect(idOf("a:b")).not.toBe(idOf("a%3Ab"));
    expect(idOf("a%3Ab")).toContain("a%253Ab");
    const ids = ["a:b", "a%3Ab", "a%253Ab", "a%b", "a%25b", "a::b", "a:%3Ab"].map(idOf);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("a Connection read's job id", () => {
  it("is the Connection id behind a word, so it can be neither the fan-out's bare id nor a preparation's", () => {
    const connectionId = "01920000-0000-7000-8000-0000000000c1";
    expect(connectionReadJobId(connectionId)).toBe(`read ${connectionId}`);
    expect(connectionReadJobId(connectionId)).not.toBe(vaultRefreshJobId(connectionId));
    expect(connectionReadJobId(connectionId)).not.toContain(":");
  });
});

describe("the queues, as data", () => {
  it("lists the fan-out, reads, long reads, a Device's preparations and chores apart", () => {
    expect(QUEUE_NAMES).toEqual(["fan-out", "refresh", "refresh-long", "refresh-experimental", "prepare", "housekeeping", "billing"]);
  });
});
