import { describe, expect, it } from "vitest";
import { permissionsUrlOf, revocationEndpointOf } from "../src/modules/ingestion/auth-kind.js";
import { catalogEntryOf } from "../src/modules/ingestion/source-catalog.js";
import { InMemoryRequestBudget, budgetForRequest, type RequestBudgetDeclaration } from "../src/modules/ingestion/request-budget.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { GMAIL_SOURCE_TYPE } from "../src/modules/ingestion/sources/gmail/config.js";
import { GmailAccountUnidentifiable, defineGmailSource, gmailSource } from "../src/modules/ingestion/sources/gmail/gmail.js";
import { googleDriveSource } from "../src/modules/ingestion/sources/google-drive/google-drive.js";

/**
 * **The Gmail plugin's thirteen declarations, held against the checks that run at boot**.
 *
 * Every value here was decided by one of tickets 12–19 and every one of them would be *silently*
 * wrong if a later edit changed it — which is the whole reason a declaration gets a test rather than
 * a review. The read path is `gmail-read.test.ts` (the Extractor against a fake mailbox) and
 * `gmail-source.test.ts` (the registered plugin through `SourceRuntime`); the classifier's eighteen
 * rows are `gmail-classifier.test.ts`'s; the paths, the file and the picker have their own files.
 * What is left, and what lives here, is the object itself.
 */

/** The catalog's own derivation, so an assertion compares what the *route* serves. */
const AVAILABLE = { hasOauthClient: () => true, publicOrigin: undefined };

describe("the thirteen slots, as the registry validates them", () => {
  it("registers, at startup", () => {
    // `register` refuses a duplicate key, a `configSchema` that is not an object, a budget whose
    // numbers cannot satisfy a call or whose hosts do not match `apiHosts` **in either direction**, a
    // browse tree with nowhere to write what it browses, and a classifier that answers outside the
    // vocabulary. All six are assertions about this object.
    expect(() => new SourceRegistry().register(gmailSource)).not.toThrow();
    expect(gmailSource.sourceType).toBe(GMAIL_SOURCE_TYPE);
    expect(gmailSource.sourceType).toBe("gmail");
  });

  it("registers beside Drive, because two Google Sources are two rows and not a duplicate", () => {
    // Both are in `SourceCatalog.onModuleInit` and both share one OAuth client. A shared
    // client is not a shared key: `#assertSourceTypeIsFree` is keyed on `sourceType` alone.
    const registry = new SourceRegistry();
    registry.register(googleDriveSource);
    expect(() => registry.register(gmailSource)).not.toThrow();
    expect(registry.list().map((plugin) => plugin.sourceType).sort()).toEqual(["gmail", "google_drive"]);
  });

  it("shares Gmail quota between the unchanged read lane and the100-unit send lane", () => {
    expect(gmailSource.budget).toEqual({
      "gmail.googleapis.com": { quota: "google-gmail", capacity: 400, refillPerMinute: 5_000, costPerCall: 40 },
      "gmail.googleapis.com/gmail/v1/users/me/messages/send": { quota: "google-gmail", capacity: 400, refillPerMinute: 5_000, costPerCall: 100 },
    });

    const declaration = gmailSource.budget["gmail.googleapis.com"];
    if (!declaration) throw new Error("Gmail budgets the host it may reach");
    // The four refusals, restated from outside so a later edit has to delete an assertion to break
    // one. The fourth is the prototype's incident in one line: the bucket is seeded at `capacity` on
    // every process start, so a whole minute's allowance would hand every deploy and every
    // crash-loop a burst the provider meters per minute and we do not pace at all.
    expect(declaration.quota.trim().length).toBeGreaterThan(0);
    expect(declaration.costPerCall).toBeGreaterThan(0);
    expect(declaration.costPerCall).toBeLessThanOrEqual(declaration.capacity);
    expect(declaration.capacity * 4).toBeLessThanOrEqual(declaration.refillPerMinute);

    // ⚠ And the quota is the **API**, never the vendor: `budgetKeyOf` is `${quota}:${account}`, so a
    // Gmail throttle must not pause a Drive crawl on the same Google account.
    expect(declaration.quota).not.toBe(googleDriveSource.budget["www.googleapis.com"]?.quota);
  });

  it("⚠ never releases more than Google's 6 000 units in any minute — from a full bucket, and from one a throttle refilled", async () => {
    // ⚠ **The fourth tooth is not this invariant, and production is where the difference showed.**
    // `capacity * 4 <= refillPerMinute` bounds the opening burst; it says nothing about the burst
    // *plus* the minute of refill that follows it, and both buckets seed at `capacity` and refill to
    // `capacity` during every pause. So the first minute of a body pass, and the first minute after
    // every 60 s throttle pause, releases `capacity + refillPerMinute` — and a declaration whose
    // refill *is* the ceiling releases more than the ceiling by exactly one burst. Google answered
    // that with `403 rateLimitExceeded … 'Units per minute per user'` on every read while the Redis
    // bucket showed us spending at precisely the declared rate.
    //
    // The number is Google's, not ours [`gmail-api-facts.md` §7; the Cloud Console on 2026-09-03],
    // and the release is measured through the bucket's own refill arithmetic rather than recomputed
    // from the declaration — the test would otherwise pass by construction.
    const declaration = gmailSource.budget["gmail.googleapis.com"];
    if (!declaration) throw new Error("Gmail budgets the host it may reach");
    const GOOGLE_UNITS_PER_MINUTE_PER_USER = 6_000;

    expect(await unitsReleasedInTheWorstMinute(declaration, "full")).toBeLessThanOrEqual(GOOGLE_UNITS_PER_MINUTE_PER_USER);
    expect(await unitsReleasedInTheWorstMinute(declaration, "after a pause")).toBeLessThanOrEqual(
      GOOGLE_UNITS_PER_MINUTE_PER_USER,
    );
  });

  it("derives its one API host from the endpoints it was built against", () => {
    // The property `google-drive.ts` states and this file proves for the second Source: `apiHosts`
    // and the budget key come from **one** value, so a plugin pointed at a fake mailbox is budgeted
    // and allowlisted for that mailbox with no second edit — which is what makes the read path
    // drivable at all.
    const authKind = gmailSource.authKind;
    if (authKind.kind !== "oauth2-refresh") throw new Error("Gmail is an OAuth refresh Source");
    expect(authKind.apiHosts).toEqual(["gmail.googleapis.com"]);
    expect(budgetForRequest(gmailSource.budget, "https://gmail.googleapis.com/gmail/v1/users/me/threads/t")?.costPerCall).toBe(40);
    expect(budgetForRequest(gmailSource.budget, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send")?.costPerCall).toBe(100);

    const local = defineGmailSource({ gmailApiBaseUrl: "http://127.0.0.1:4711/gmail/v1" });
    const localAuth = local.authKind;
    if (localAuth.kind !== "oauth2-refresh") throw new Error("the endpoint parameter does not change the AuthKind");
    expect(localAuth.apiHosts).toEqual(["127.0.0.1:4711"]);
    expect(budgetForRequest(local.budget, "http://127.0.0.1:4711/gmail/v1/users/me/threads/t")?.costPerCall).toBe(40);
    expect(budgetForRequest(local.budget, "http://127.0.0.1:4711/gmail/v1/users/me/messages/send")?.costPerCall).toBe(100);
    expect(() => new SourceRegistry().register(local)).not.toThrow();
  });

  it("asks for gmail.readonly through the one Google client, and declares no revocation endpoint", () => {
    const authKind = gmailSource.authKind;
    if (authKind.kind !== "oauth2-refresh") throw new Error("Gmail is an OAuth refresh Source");

    // The floor for **bodies**. `gmail.metadata` is cheaper in
    // review and cannot return one, which is the whole product.
    expect(authKind.scopes).toEqual(["https://www.googleapis.com/auth/gmail.readonly"]);
    // `google`, not `gmail`: verification and revocation are scoped to the Cloud **project**, so all
    // three Google Sources resolve against the one configured client.
    expect(authKind.oauthClient).toEqual({ from: "config", key: "google" });
    expect(authKind.oauthClient).toEqual(
      googleDriveSource.authKind.kind === "oauth2-refresh" ? googleDriveSource.authKind.oauthClient : undefined,
    );

    // ⚠⚠ **The absence is the declaration**. Google's revocation is project-wide, so
    // revoking on a Gmail disconnect would destroy this Account's Drive and Calendar Connections in
    // the same call — and `permissionsUrl` is the half that makes that defensible,
    // because *we* do not revoke and the confirmation must say where **they** can.
    expect(revocationEndpointOf(authKind)).toBeUndefined();
    expect(permissionsUrlOf(authKind)).toBe("https://myaccount.google.com/permissions");
  });

  it("always opens Google's account chooser, alongside the repeat-grant consent", () => {
    const authKind = gmailSource.authKind;
    if (authKind.kind !== "oauth2-refresh") throw new Error("Gmail is an OAuth refresh Source");

    expect(authKind.extraAuthorizeParameters).toEqual({ access_type: "offline", prompt: "consent select_account" });
  });

  it("round-trips its config, and takes an absent selection to mean the whole mailbox", () => {
    // `.default([])` is what makes a `PUT` of `{}` a well-formed *everything*, mirroring Drive.
    expect(gmailSource.configSchema.parse({})).toEqual({ selection: [] });
    expect(gmailSource.configSchema.parse({ selection: ["INBOX", "Label_12"] })).toEqual({
      selection: ["INBOX", "Label_12"],
    });
    // Ids and never names, so nothing here can hold whitespace — the browse route would `404` a name
    // before the plugin saw it [`connections.controller.ts`, `FORBIDDEN_IN_A_PROVIDER_ID`].
    expect(gmailSource.configSchema.safeParse({ selection: [7] }).success).toBe(false);
    expect(gmailSource.configSchema.safeParse({ selection: "INBOX" }).success).toBe(false);
    // ⚠ `afterDate` deliberately does not exist: a date beside `selection` is invisible
    // to the widening detector, so lowering it would widen the corpus with the cursor intact.
    expect(gmailSource.configSchema.parse({ selection: [], afterDate: "2020-01-01" })).toEqual({ selection: [] });
  });
});

describe("the row a connect screen renders, built from the declarations alone", () => {
  it("claims read-only, derived from the declared grant and never typed by hand", () => {
    const entry = catalogEntryOf(gmailSource, AVAILABLE);

    // `isReadOnlyScope` recognises `.readonly`, so the promise on the consent screen is a served fact
    //  rather than a sentence somebody wrote beside a scope they then changed.
    expect(entry.scopes).toEqual(["https://www.googleapis.com/auth/gmail.readonly"]);
    expect(entry.readOnly).toBe(true);
  });

  it("⚠ is marked unavailable rather than hidden when the one Google client is not configured", () => {
    // Gmail shares Drive's client, so an unconfigured deploy loses **both** buttons at once — which
    // is exactly when hiding them would make a misconfigured deploy look like a smaller product. The row keeps its words and its form.
    const unconfigured = { ...AVAILABLE, hasOauthClient: () => false };
    const entry = catalogEntryOf(gmailSource, unconfigured);

    expect(entry.available).toBe(false);
    expect(entry.unavailableReason).toBe("not_configured");
    expect(entry.displayName).toBe("Gmail");
    expect(entry.configSchema).toMatchObject({ type: "object" });
    expect(catalogEntryOf(googleDriveSource, unconfigured).unavailableReason).toBe("not_configured");
  });

});

describe("the identity a Connection is taken on", () => {
  it("refuses an empty address rather than storing one", async () => {
    // ⚠ It costs more here than it does for Drive. An empty `provider_account_id` would make the
    // same-account check match every other unidentified Gmail Connection **and** would put two
    // mailboxes' files under one path prefix, where a shared thread id trips
    // `manifest_files_vault_id_path_key`.
    const blank = defineGmailSource({ gmailApiBaseUrl: "http://127.0.0.1:1/gmail/v1" });
    const session = { http: () => ({ send: async () => ({ json: async () => ({ emailAddress: "   " }) }) }) };

    await expect(blank.providerAccount(session as never)).rejects.toBeInstanceOf(GmailAccountUnidentifiable);
  });

  it("trims and lowercases the address, because it is a key and a path segment", async () => {
    const plugin = defineGmailSource({ gmailApiBaseUrl: "http://127.0.0.1:1/gmail/v1" });
    const session = { http: () => ({ send: async () => ({ json: async () => ({ emailAddress: " Person@Example.TEST " }) }) }) };

    // ⚠ A **pair**, and not a fifteenth slot: the mailbox, plus the principal the
    // credential acts as — `null`, because a Google credential *is* the mailbox.
    await expect(plugin.providerAccount(session as never)).resolves.toEqual({
      account: "person@example.test",
      credentialOwner: null,
      accountName: null,
    });
  });
});

/**
 * **How many units a greedy caller can pull through the in-heap bucket in its worst 60 000 ms**,
 * measured by driving a fake clock through `InMemoryRequestBudget` and reading the instants at which
 * spends were granted. The caller spends as fast as the bucket lets it for three minutes; every
 * window that opens on a granted spend is then counted, and the largest is the answer.
 *
 * `"after a pause"` first drains the bucket and pauses it for a full minute, the way the `throttled`
 * arm does — so the window it measures opens on a bucket the pause has refilled, which is the state
 * every retry after a throttle starts from.
 */
async function unitsReleasedInTheWorstMinute(
  declaration: RequestBudgetDeclaration,
  opening: "full" | "after a pause",
): Promise<number> {
  let now = 0;
  const budget = new InMemoryRequestBudget({
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  const key = { quota: declaration.quota, providerAccountId: "one@example.com" };
  const signal = new AbortController().signal;

  if (opening === "after a pause") {
    for (let calls = Math.floor(declaration.capacity / declaration.costPerCall); calls > 0; calls -= 1) {
      await budget.spend(key, declaration, signal);
    }
    budget.pause(key, now + 60_000);
  }

  const grantedAt: number[] = [];
  const horizon = now + 180_000;
  while (now < horizon) {
    await budget.spend(key, declaration, signal);
    grantedAt.push(now);
  }

  let worst = 0;
  for (let first = 0; first < grantedAt.length; first += 1) {
    const closes = (grantedAt[first] ?? 0) + 60_000;
    let past = first;
    while (past < grantedAt.length && (grantedAt[past] ?? Number.POSITIVE_INFINITY) < closes) past += 1;
    worst = Math.max(worst, (past - first) * declaration.costPerCall);
  }
  return worst;
}

it("explains common attachment formats, charset limits and demand-driven discovery", () => {
  const guide = gmailSource.instructions!.render([]);
  expect(guide).toContain("CSV, XML, YAML");
  expect(guide).toContain("charset or BOM");
  expect(guide).toContain("strict UTF-8");
  expect(guide).toContain("JSON attachments keep their existing Gmail eligibility");
  expect(guide).toContain("Explicit HTML-like attachments are excluded");
  expect(guide).toContain("original Content-Type header");
  expect(guide).toContain("no complete-history deadline");
  expect(guide).toContain("next ordinary read");
});
