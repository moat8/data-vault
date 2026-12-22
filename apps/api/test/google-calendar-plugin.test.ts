import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { permissionsUrlOf, revocationEndpointOf } from "../src/modules/ingestion/auth-kind.js";
import { catalogEntryOf } from "../src/modules/ingestion/source-catalog.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { gmailSource } from "../src/modules/ingestion/sources/gmail/gmail.js";
import { GOOGLE_CALENDAR_SOURCE_TYPE } from "../src/modules/ingestion/sources/google-calendar/config.js";
import {
  CalendarAccountUnidentifiable,
  defineGoogleCalendarSource,
  googleCalendarSource,
} from "../src/modules/ingestion/sources/google-calendar/google-calendar.js";
import { googleDriveSource } from "../src/modules/ingestion/sources/google-drive/google-drive.js";
import { permissionFamilies, sourceOperationContracts } from "../src/modules/ingestion/source-operation.js";

/**
 * **The Calendar plugin's thirteen declarations, held against the checks that run at boot**.
 *
 * Every value here was decided by one of tickets 21–28 and every one of them would be *silently*
 * wrong if a later edit changed it — which is the whole reason a declaration gets a test rather than a
 * review. The read path is `google-calendar-read.test.ts` (the Extractor against a fake calendar) and
 * `google-calendar-source.test.ts` (the registered plugin through `SourceRuntime`); the classifier's
 * rows, the corpus law, the paths, the file and the picker have their own files. What is left, and
 * what lives here, is the object itself.
 */

/** The catalog's own derivation, so an assertion compares what the *route* serves. */
const AVAILABLE = { hasOauthClient: () => true, publicOrigin: undefined };

describe("the thirteen slots, as the registry validates them", () => {
  it("publishes seven native Calendar operations without changing the synchronization grant", () => {
    const registry = new SourceRegistry();
    registry.register(googleCalendarSource);
    expect(sourceOperationContracts(registry.list()).map(operation => [operation.source_type, operation.operation_id, operation.effect])).toEqual([
      ["google_calendar", "events.delete", "write"], ["google_calendar", "events.get", "read"], ["google_calendar", "events.insert", "write"], ["google_calendar", "events.instances", "read"], ["google_calendar", "events.list", "read"], ["google_calendar", "events.patch", "write"], ["google_calendar", "events.rsvp", "write"],
    ]);
    expect(googleCalendarSource.authKind).toMatchObject({scopes: ["https://www.googleapis.com/auth/calendar.readonly"]});
  });
  it("keeps the generated owner component fixture aligned with the Source profiles", () => {
    const fixture = JSON.parse(readFileSync(new URL("../../web/test/fixtures/google-calendar-operation-permissions.json", import.meta.url), "utf8"));
    expect(fixture).toEqual({enabled: true, families: permissionFamilies(googleCalendarSource.operations ?? {})});
  });
  it("keeps native string-map constraints in generated input and result schemas", () => {
    const contracts = sourceOperationContracts([googleCalendarSource]);
    const insert = contracts.find(operation => operation.operation_id === "events.insert")!;
    const get = contracts.find(operation => operation.operation_id === "events.get")!;
    for (const schema of [insert.input_schema, get.result_schema]) {
      expect(JSON.stringify(schema)).toContain('"additionalProperties":{"type":"string"}');
    }
  });
  it("exports lowercase RFC3339 acceptance in the discovery schema as well as runtime validation", () => {
    const input = sourceOperationContracts([googleCalendarSource]).find(operation => operation.operation_id === "events.list")!.input_schema as {properties: {query: {properties: {timeMin: {pattern: string}}}}};
    expect(new RegExp(input.properties.query.properties.timeMin.pattern).test("2026-11-04t09:00:00z")).toBe(true);
  });
  it("registers, at startup", () => {
    // `register` refuses a duplicate key, a `configSchema` that is not an object, a budget whose
    // numbers cannot satisfy a call or whose hosts do not match `apiHosts` **in either direction**, a
    // browse tree with nowhere to write what it browses, and a classifier that answers outside the
    // vocabulary. All of them are assertions about this object.
    expect(() => new SourceRegistry().register(googleCalendarSource)).not.toThrow();
    expect(googleCalendarSource.sourceType).toBe(GOOGLE_CALENDAR_SOURCE_TYPE);
    expect(googleCalendarSource.sourceType).toBe("google_calendar");
  });

  it("registers beside Drive and Gmail, because three Google Sources are three rows", () => {
    // All three are in `SourceCatalog.onModuleInit` and all three share one OAuth client.
    // A shared client is not a shared key: `#assertSourceTypeIsFree` is keyed on `sourceType` alone.
    const registry = new SourceRegistry();
    registry.register(googleDriveSource);
    registry.register(gmailSource);
    expect(() => registry.register(googleCalendarSource)).not.toThrow();
    expect(registry.list().map((plugin) => plugin.sourceType)).toEqual(["google_drive", "gmail", "google_calendar"]);
  });

  it("⚠ declares one budget, on one host, and it clears all four of the boot's teeth", () => {
    // PATCH consumes3 units; URL-based budgets conservatively price the shared lane at that ceiling.
    expect(googleCalendarSource.budget).toEqual({
      "www.googleapis.com": { quota: "google-calendar", capacity: 40, refillPerMinute: 600, costPerCall: 3 },
    });

    const declaration = googleCalendarSource.budget["www.googleapis.com"];
    if (!declaration) throw new Error("Calendar budgets the host it may reach");
    expect(declaration.quota.trim().length).toBeGreaterThan(0);
    expect(declaration.costPerCall).toBeGreaterThan(0);
    expect(declaration.costPerCall).toBeLessThanOrEqual(declaration.capacity);
    // A whole minute's allowance, spendable instantly. which gives `2 400 > 600` and **fails the
    // boot**. `#refill` seeds a missing bucket at exactly `capacity` on every
    // process start, so that value would reproduce the prototype's burst-then-wall by construction.
    expect(declaration.capacity * 4).toBeLessThanOrEqual(declaration.refillPerMinute);
    expect(() => new SourceRegistry().register({ ...googleCalendarSource, budget: { "www.googleapis.com": { ...declaration, capacity: 600 } } })).toThrow();
  });

  it("⚠ shares Drive's API host and cannot share its bucket, because the quota is the API", () => {
    // `www.googleapis.com` serves Drive **and** Calendar, and 21's own refuted finding is confirmed a
    // third time here: the bucket key is `(quota, providerAccountId)` [`budgeted-transport.ts`], so a
    // Calendar throttle cannot pause a Drive crawl on the same Google account. The declaration is the
    // only thing that keeps them apart, which is why it is asserted rather than assumed.
    const authKind = googleCalendarSource.authKind;
    if (authKind.kind !== "oauth2-refresh") throw new Error("Calendar is an OAuth refresh Source");
    expect(authKind.apiHosts).toEqual(["www.googleapis.com"]);
    expect(Object.keys(googleDriveSource.budget)).toContain("www.googleapis.com");
    expect(googleCalendarSource.budget["www.googleapis.com"]?.quota).not.toBe(
      googleDriveSource.budget["www.googleapis.com"]?.quota,
    );
  });

  it("derives its one API host from the endpoints it was built against", () => {
    // The property both shipped plugins state and this file proves for the third Source: `apiHosts`
    // and the budget key come from **one** value, so a plugin pointed at a fake calendar is budgeted
    // and allowlisted for that calendar with no second edit — which is what makes the read path
    // drivable at all.
    const local = defineGoogleCalendarSource({ calendarApiBaseUrl: "http://127.0.0.1:4713/calendar/v3" });
    const localAuth = local.authKind;
    if (localAuth.kind !== "oauth2-refresh") throw new Error("the endpoint parameter does not change the AuthKind");
    expect(localAuth.apiHosts).toEqual(["127.0.0.1:4713"]);
    expect(Object.keys(local.budget)).toEqual(["127.0.0.1:4713"]);
    expect(() => new SourceRegistry().register(local)).not.toThrow();
  });

  it("⚠⚠ asks for calendar.readonly alone, through the one Google client, and revokes nothing", () => {
    const authKind = googleCalendarSource.authKind;
    if (authKind.kind !== "oauth2-refresh") throw new Error("Calendar is an OAuth refresh Source");

    // ⚠⚠ **The ownerless decision, decided**. The alternative minimum is
    // `calendar.events.readonly` **+** `calendar.calendarlist.readonly` — narrower on paper, identical
    // in verification, and precisely the granular-consent trigger: unticking one box produces a
    // connect that `oauth-flow.service.ts` refuses with `insufficient_scopes` **before** a credential
    // is attached, for a reason the person cannot see and cannot repair. A single scope has no
    // half-grant. The assertion is the length as much as the value.
    expect(authKind.scopes).toEqual(["https://www.googleapis.com/auth/calendar.readonly"]);
    expect(authKind.scopes).toHaveLength(1);
    // ⚠ And `calendar.events.readonly` alone is the default that ships when nobody owns this
    // decision — it cannot list calendars, so ruling 2's corpus would be unreachable.
    expect(authKind.scopes[0]).not.toContain("events.readonly");

    // `google`, not `google_calendar`: verification and revocation are scoped to the Cloud **project**,
    // so all three Google Sources resolve against the one configured client.
    expect(authKind.oauthClient).toEqual({ from: "config", key: "google" });
    expect(authKind.oauthClient).toEqual(
      gmailSource.authKind.kind === "oauth2-refresh" ? gmailSource.authKind.oauthClient : undefined,
    );

    // ⚠⚠ **The absence is the declaration**. Google's revocation is project-wide, so
    // revoking on a Calendar disconnect would destroy this Account's Drive and Gmail Connections in
    // the same call — and `permissionsUrl` is the half that makes that defensible.
    expect(revocationEndpointOf(authKind)).toBeUndefined();
    expect(permissionsUrlOf(authKind)).toBe("https://myaccount.google.com/permissions");
  });

  it("always opens Google's account chooser, alongside the repeat-grant consent", () => {
    const authKind = googleCalendarSource.authKind;
    if (authKind.kind !== "oauth2-refresh") throw new Error("Calendar is an OAuth refresh Source");

    expect(authKind.extraAuthorizeParameters).toEqual({ access_type: "offline", prompt: "consent select_account" });
  });

  it("round-trips its config, and takes an absent selection to mean every calendar", () => {
    expect(googleCalendarSource.configSchema.parse({})).toEqual({ selection: [] });
    expect(googleCalendarSource.configSchema.parse({ selection: ["work@example.test"] })).toEqual({
      selection: ["work@example.test"],
    });
    // Ids and never names: a calendar can be renamed at any time, and
    // `calendarList`'s own incremental sync never reports a rename at all.
    expect(googleCalendarSource.configSchema.safeParse({ selection: [7] }).success).toBe(false);
    expect(googleCalendarSource.configSchema.safeParse({ selection: "work@example.test" }).success).toBe(false);
    // ⚠ There is deliberately **no** `timeMin`/`timeMax` [ruling 4, `config.ts`]: a date beside
    // `selection` is invisible to the widening detector, so lowering a cut-off would widen the corpus
    // with nothing detecting it.
    expect(googleCalendarSource.configSchema.parse({ selection: [], timeMin: "2020-01-01" })).toEqual({ selection: [] });
  });
});

describe("the row a connect screen renders, built from the declarations alone", () => {
  it("claims read-only, derived from the declared grant and never typed by hand", () => {
    const entry = catalogEntryOf(googleCalendarSource, AVAILABLE);

    // `isReadOnlyScope` recognises `.readonly`, so the consent screen's promise is a served fact.
    expect(entry.scopes).toEqual(["https://www.googleapis.com/auth/calendar.readonly"]);
    expect(entry.readOnly).toBe(true);
  });

  it("⚠ is marked unavailable rather than hidden when the one Google client is not configured", () => {
    // Three Sources behind one client, so an unconfigured deploy loses **three** buttons at once —
    // which is exactly when hiding them would make a misconfigured deploy look like a smaller product. The row keeps its words and its form.
    const unconfigured = { ...AVAILABLE, hasOauthClient: () => false };
    const entry = catalogEntryOf(googleCalendarSource, unconfigured);

    expect(entry.available).toBe(false);
    expect(entry.unavailableReason).toBe("not_configured");
    expect(entry.displayName).toBe("Google Calendar");
    expect(entry.configSchema).toMatchObject({ type: "object" });
  });
});

describe("the identity a Connection is taken on", () => {
  const listing = (items: readonly Record<string, unknown>[]) => ({
    http: () => ({ send: async () => ({ json: async () => ({ items }) }) }),
  });

  it("takes the primary calendar's id, which at Google is the account address", async () => {
    const plugin = defineGoogleCalendarSource({ calendarApiBaseUrl: "http://127.0.0.1:1/calendar/v3" });
    const session = listing([
      { id: "en.uk#holiday@group.v.calendar.google.com", accessRole: "reader" },
      { id: " Person@Example.TEST ", primary: true, accessRole: "owner" },
    ]);

    // Trimmed and lowercased, because the value is two things at once: half of
    // `(vault_id, source_type, provider_account_id)`, and a **path segment** in every file this
    // Source writes. A case difference in either is a second Connection or a second folder.
    // ⚠ A **pair**, and not a fifteenth slot: the account, plus the principal the
    // credential acts as. Calendar declares `null` because a Google credential *is* the account.
    await expect(plugin.providerAccount(session as never)).resolves.toEqual({
      account: "person@example.test",
      credentialOwner: null,
      accountName: null,
    });
  });

  it("⚠ refuses a listing with no primary entry rather than storing an empty identity", async () => {
    const plugin = defineGoogleCalendarSource({ calendarApiBaseUrl: "http://127.0.0.1:1/calendar/v3" });

    // An empty `provider_account_id` would make the same-account check match every other unidentified
    // Calendar Connection **and** would put two accounts' files under one path prefix, where a
    // calendar shared into both trips `manifest_files_vault_id_path_key`.
    await expect(plugin.providerAccount(listing([{ id: "team@example.test", accessRole: "reader" }]) as never)).rejects.toBeInstanceOf(
      CalendarAccountUnidentifiable,
    );
    // And a primary whose id is blank is the same answer, not a blank path segment.
    await expect(plugin.providerAccount(listing([{ id: "   ", primary: true }]) as never)).rejects.toBeInstanceOf(
      CalendarAccountUnidentifiable,
    );
  });
});
