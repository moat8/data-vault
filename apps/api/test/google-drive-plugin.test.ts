import { describe, expect, it } from "vitest";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { GOOGLE_DRIVE_SOURCE_TYPE } from "../src/modules/ingestion/sources/google-drive/config.js";
import {
  DriveApi,
  GOOGLE_DRIVE_ENDPOINTS,
  a1Range,
  childrenQuery,
  driveQueryLiteral,
  folderQuery,
} from "../src/modules/ingestion/sources/google-drive/drive-api.js";
import {
  GOOGLE_FOLDER_MIME_TYPE,
  GOOGLE_SHORTCUT_MIME_TYPE,
  enumerableClassOf,
} from "../src/modules/ingestion/sources/google-drive/enumerable.js";
import { classifyDriveError } from "../src/modules/ingestion/sources/google-drive/errors.js";
import { driveObjectVersion, splitSourceObjectId, toCsv } from "../src/modules/ingestion/sources/google-drive/extractor.js";
import { googleDriveSource } from "../src/modules/ingestion/sources/google-drive/google-drive.js";
import { classifyCalendarError } from "../src/modules/ingestion/sources/google-calendar/errors.js";
import { classifyGmailError } from "../src/modules/ingestion/sources/gmail/errors.js";
import { HttpResponseError, RequestTimedOut, toHttpResponse } from "../src/modules/ingestion/transport.js";

/**
 * **The Drive plugin's declarations, and the four pure modules behind them**.
 *
 * Everything here is decided by a ticket and would be silently wrong if a later edit changed it:
 * the slots as the registry validates them, the classifier table transcribed from
 * the **version** a census names an object at, and the two small
 * string functions that carry Manifest identity and a CSV between them. The read path itself is
 * `google-drive-read.test.ts`, driven through a fake Drive.
 */

/**
 * ⚠ **Every one of these takes a URL, and after 2026-08-07 that is the load-bearing argument rather
 * than a detail** [`driveRequestScope`]. A `403` means different things at different places, so a
 * classifier test that did not say *where* would be asserting about a rule that no longer exists.
 * The default is the **listing**, which is the conservative end.
 */
const LIST_URL = "https://www.googleapis.com/drive/v3/files";
const EXPORT_URL = "https://www.googleapis.com/drive/v3/files/doc-q3/export?mimeType=text%2Fmarkdown";
const DOWNLOAD_URL = "https://www.googleapis.com/drive/v3/files/txt-notes?alt=media";
const METADATA_URL = "https://www.googleapis.com/drive/v3/files/doc-q3?fields=id%2Cname";
const SHEET_TABS_URL = "https://sheets.googleapis.com/v4/spreadsheets/sheet-budget?fields=sheets.properties";
const SHEET_VALUES_URL = "https://sheets.googleapis.com/v4/spreadsheets/sheet-budget/values:batchGet";

const driveError = (
  status: number,
  reason: string,
  url = LIST_URL,
  message = reason,
): HttpResponseError =>
  new HttpResponseError(
    { method: "GET", url },
    toHttpResponse(
      status,
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ error: { errors: [{ domain: "global", reason, message }], code: status, message } })),
    ),
  );

describe("the twelve slots, as the registry validates them", () => {
  it("registers, at startup", () => {
    // `register` refuses a duplicate key, a `configSchema` that is not an object, a budget whose
    // numbers cannot satisfy a call or whose hosts do not match `apiHosts` **in either direction**,
    // a browse tree with nowhere to write what it browses, and a classifier outside the vocabulary.
    // All five are assertions about this object.
    expect(() => new SourceRegistry().register(googleDriveSource)).not.toThrow();
    expect(googleDriveSource.sourceType).toBe(GOOGLE_DRIVE_SOURCE_TYPE);
  });

  it("declares one budget per API host, in two currencies", () => {
    // ⚠ The finding that made `budget` a map: Drive meters in **quota units** (325 000/min/user) and
    // Sheets in **requests** (60/min/user) — a 5 400× difference in incompatible units. One
    // declaration would have throttled a Drive crawl because a Sheets call was busy.
    //
    // ⚠ **`capacity` is not `refillPerMinute` any more, on either host**: the bucket
    // is seeded at `capacity` on every process start, so declaring a whole minute's allowance
    // reproduced the prototype's burst-then-wall by construction. The rule is *capacity ≈ four
    // seconds of refill, floored at ten calls* — 20 000 for Drive (~3.7 s, 100 downloads), and for
    // Sheets the floor decides, because four seconds of 60/minute is four requests.
    expect(googleDriveSource.budget).toEqual({
      "www.googleapis.com": { quota: "google-drive", capacity: 20_000, refillPerMinute: 325_000, costPerCall: 200 },
      "sheets.googleapis.com": {
        quota: "google-sheets",
        capacity: 10,
        refillPerMinute: 40,
        costPerCall: 1,
        project: { capacity: 10, refillPerMinute: 240 },
      },
      "docs.googleapis.com": {quota: "google-docs-read", capacity: 20, refillPerMinute: 240, costPerCall: 5, project: {capacity: 200, refillPerMinute: 2400}},
    });
    // Both declarations pass `#assertBudgetIsSpendable`'s fourth tooth, which is the thing that
    // keeps the rule from drifting back out: a quarter of a minute's refill is the hard ceiling.
    for (const declaration of Object.values(googleDriveSource.budget)) {
      expect(declaration.capacity * 4).toBeLessThanOrEqual(declaration.refillPerMinute);
    }
    // Both hosts are reachable and both are budgeted — the agreement `SourceRegistry` checks.
    expect([...(googleDriveSource.authKind.kind === "oauth2-refresh" ? googleDriveSource.authKind.apiHosts : [])].sort()).toEqual(
      ["docs.googleapis.com", "sheets.googleapis.com", "www.googleapis.com"],
    );
  });

  it("asks for one scope and declares no revocation endpoint", () => {
    const authKind = googleDriveSource.authKind;
    if (authKind.kind !== "oauth2-refresh") throw new Error("Drive is an OAuth refresh Source");

    expect(authKind.scopes).toEqual(["https://www.googleapis.com/auth/drive.readonly"]);
    expect(authKind.oauthClient).toEqual({ from: "config", key: "google" });
    // Google's revocation is **project-wide**, so revoking on
    // disconnect of Drive would destroy this Account's Gmail and Calendar in the same
    // call. The absence is the declaration, and it has to stay an absence.
    expect(authKind.revocationEndpoint).toBeUndefined();
  });

  it("always opens Google's account chooser, alongside the repeat-grant consent", () => {
    const authKind = googleDriveSource.authKind;
    if (authKind.kind !== "oauth2-refresh") throw new Error("Drive is an OAuth refresh Source");

    expect(authKind.extraAuthorizeParameters).toEqual({ access_type: "offline", prompt: "consent select_account" });
  });

  it("⚠⚠ declares a census, which is what deletes the clock and the change feed together", () => {
    // This asserted `fullEveryMs: 24h` — *"the latency of every deletion in the design"*, set by what
    // a full re-export cost rather than by what the latency should be  — and
    // then, for one wave, `{ kind: "incremental" }` with no interval at all. **The field was deleted
    // rather than retuned**, and this is the declaration that made that safe: Drive
    // lists its corpus far more cheaply than it renders it, so it censuses on every read and its
    // deletion latency is the **pulse interval** rather than a number anybody chose.
    expect(googleDriveSource.enumeration).toEqual({ kind: "census" });

    // ⚠ The three consequences the declaration carries, each checked rather than assumed — the
    // compiler proves them at the plugin's own definition [`source-plugin.ts`], and this is the same
    // claim from outside, where a later edit would have to delete an assertion to break it.
    expect(googleDriveSource.prepare).toBe("byObject");
    expect(typeof (googleDriveSource.extractor as { census?: unknown }).census).toBe("function");
    // **Absent, not optional.** An `enumerate` that yielded nothing would be a complete full pass
    // over zero objects — `full-connection` coverage, deletion permit, and every row of the
    // Connection removed.
    expect((googleDriveSource.extractor as { enumerate?: unknown }).enumerate).toBeUndefined();
  });

  it("is addressable and offers a browse tree", () => {
    expect(googleDriveSource.prepare).toBe("byObject");
    expect(googleDriveSource.selection).not.toBeNull();
    // The selection lives in `connections.config.selection`, and the registry refuses a browse tree
    // whose `configSchema` has nowhere to write what was browsed.
    expect(Object.keys(googleDriveSource.configSchema.shape)).toEqual(["selection"]);
  });

  it("defaults an absent selection to all of Drive", () => {
    expect(googleDriveSource.configSchema.parse({})).toEqual({ selection: [] });
  });

  it("declares a fifteen-minute floor and no multiple — the fourteenth slot", () => {
    expect(googleDriveSource.minReadInterval).toEqual({ floorMs: 900_000, passMultiple: 0 });
  });
});

describe("what Drive holds that this Source can land", () => {
  it("enumerates native Docs, native Sheets and uploaded text", () => {
    expect(enumerableClassOf({ mimeType: "application/vnd.google-apps.document", name: "example" })).toBe("document");
    expect(enumerableClassOf({ mimeType: "application/vnd.google-apps.spreadsheet", name: "example" })).toBe("spreadsheet");
    expect(enumerableClassOf({ mimeType: "text/plain", name: "example" })).toBe("uploaded_file");
    expect(enumerableClassOf({ mimeType: "text/markdown", name: "example" })).toBe("uploaded_file");
    expect(enumerableClassOf({ mimeType: "text/csv", name: "example" })).toBe("uploaded_file");
    expect(enumerableClassOf({ mimeType: "application/json", name: "example" })).toBe("uploaded_file");
  });

  it("makes binaries, Slides, Forms, Drawings, folders and shortcuts invisible rather than skipped", () => {
    // ⚠ `undefined` here is *not an object of this corpus*, which is stronger than *not readable*.
    // A `forbidden` skip would downgrade every full read's coverage and permanently disable deletion
    // for anyone who keeps a photo in Drive.
    for (const invisible of [
      "image/jpeg",
      "application/vnd.google-apps.presentation",
      "application/vnd.google-apps.form",
      "application/vnd.google-apps.drawing",
      GOOGLE_FOLDER_MIME_TYPE,
      // ⚠ A shortcut is not an independent grant: following one would let a link inside a selected
      // folder smuggle in a document from a folder the user did not select. Its target arrives on its own if it is in the corpus and selected.
      GOOGLE_SHORTCUT_MIME_TYPE,
    ]) {
      expect(enumerableClassOf({ mimeType: invisible, name: "example" }), invisible).toBeUndefined();
    }
  });
});

describe("what a Drive request is given to answer in", () => {
  it("gives every per-workbook call two minutes, and a corpus listing the transport's default", async () => {
    // The tab list is a census call, but it asks about *one* workbook — and its
    // 30 s timeout ended a census eight minutes in, which a census pays for from the top.
    const seen: { url: string; timeoutMs: number | undefined }[] = [];
    const api = new DriveApi(
      {
        http: () => ({
          send: async (request: { url: string; timeoutMs?: number }) => {
            seen.push({ url: request.url, timeoutMs: request.timeoutMs });
            return toHttpResponse(200, { "content-type": "application/json" }, Buffer.from("{}"));
          },
        }),
      } as never,
      GOOGLE_DRIVE_ENDPOINTS,
    );

    await api.spreadsheetTabs("sheet-1");
    await api.spreadsheetValues("sheet-1", [{ sheetId: 0, title: "Tab", index: 0 }]);
    await api.exportFile("doc-1", "text/markdown");
    await api.listFiles({ stream: { kind: "user" }, query: "trashed = false", pageToken: undefined });

    expect(seen.map((request) => request.timeoutMs)).toEqual([120_000, 120_000, 120_000, undefined]);
  });
});

describe("the classifier, transcribed from the research", () => {
  it("branches on reason and never on status — 403 and 429 say the same thing", () => {
    // Google documents `rateLimitExceeded` under **both**. with bodies identical except for `code`.
    expect(classifyDriveError(driveError(403, "rateLimitExceeded")).kind).toBe("throttled");
    expect(classifyDriveError(driveError(429, "rateLimitExceeded")).kind).toBe("throttled");
    expect(classifyDriveError(driveError(403, "userRateLimitExceeded")).kind).toBe("throttled");
    expect(classifyDriveError(driveError(403, "dailyLimitExceeded")).kind).toBe("throttled");
  });

  it("⚠ files one object's refused bytes against that object whatever the status, not just a 403", () => {
    // `400 INVALID_ARGUMENT — Invalid range: 'Q1 — Übersicht'` on one workbook's
    // tab ended a read at 483 bodies of 5 339 and landed nothing. The positional rule had read
    // `403` alone, so every other status on a content request was `fatal`.
    const sheets400 = new HttpResponseError(
      { method: "GET", url: SHEET_VALUES_URL },
      toHttpResponse(
        400,
        { "content-type": "application/json" },
        Buffer.from(JSON.stringify({ error: { code: 400, message: "Invalid range: 'Q1 — Übersicht'", status: "INVALID_ARGUMENT" } })),
      ),
    );

    expect(classifyDriveError(sheets400)).toMatchObject({ kind: "unretrievable", code: "refused_by_source" });
    expect(classifyDriveError(driveError(429, "unknownReason", EXPORT_URL)).kind).toBe("unretrievable");
    // ⚠ The two exclusions the widening must not swallow: `404` keeps its better answer, and a
    // refusal of the *listing* is still the Connection's problem.
    expect(classifyDriveError(driveError(404, "notFound", DOWNLOAD_URL)).kind).toBe("itemGone");
    expect(classifyDriveError(driveError(400, "badRequest", LIST_URL)).kind).toBe("fatal");
  });

  it("renews the credential on a 401 in either envelope, because a long census outlives a token", () => {
    // ⚠ Nothing renews proactively [`credential-renewal.ts`], so a `401` *is* the
    // renewal trigger — and an hour-long Drive census meets one by construction. Sheets says
    // `UNAUTHENTICATED` where Drive says `authError`, and while only the legacy word was known the
    // read ended `fatal` at 4 904 files of 5 339, an hour in, with nothing landed.
    const unauthenticated = new HttpResponseError(
      { method: "GET", url: SHEET_TABS_URL },
      toHttpResponse(
        401,
        { "content-type": "application/json" },
        Buffer.from(JSON.stringify({ error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } })),
      ),
    );

    expect(classifyDriveError(unauthenticated).kind).toBe("credentialStale");
    expect(classifyDriveError(driveError(401, "authError")).kind).toBe("credentialStale");
  });

  it("retries a request that got no answer, in every Google classifier, and still ends a cancelled read", () => {
    // A first Drive read died on its third body: one slow request hit the
    // transport's 30 s timeout, and a bare `AbortError` was `fatal`. A timeout and a reset are now
    // asked again; the read's own cancellation (`AbortError`) still ends it.
    const timedOut = new RequestTimedOut({ method: "GET", url: "https://www.googleapis.com/drive/v3/files/x" }, 30_000);
    const reset = new TypeError("fetch failed");
    const cancelled = new DOMException("This operation was aborted", "AbortError");
    for (const classify of [classifyDriveError, classifyGmailError, classifyCalendarError]) {
      expect(classify(timedOut).kind).toBe("retry");
      expect(classify(reset).kind).toBe("retry");
      expect(classify(cancelled).kind).toBe("fatal");
    }
  });

  it("⚠ reads Sheets v4's AIP-193 envelope too — a Sheets 429 is a throttle, not a dead read", () => {
    // This body, with no legacy `errors[]`, answered `fatal` on the 394th
    // file and the Connection landed nothing.
    const sheetsError = (status: number, grpcStatus: string, details: readonly object[], url: string) =>
      new HttpResponseError(
        { method: "GET", url },
        toHttpResponse(
          status,
          { "content-type": "application/json" },
          Buffer.from(JSON.stringify({ error: { code: status, message: "…", status: grpcStatus, details } })),
        ),
      );
    const quota = [
      { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED", domain: "googleapis.com" },
      { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
    ];
    for (const url of [SHEET_TABS_URL, SHEET_VALUES_URL]) {
      expect(classifyDriveError(sheetsError(429, "RESOURCE_EXHAUSTED", quota, url)).kind).toBe("throttled");
      expect(classifyDriveError(sheetsError(429, "RESOURCE_EXHAUSTED", [], url)).kind).toBe("throttled");
    }
    // And a refusal of the Sheets API itself still fails the read, as it did before any reason was read.
    const disabled = [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED" }];
    expect(classifyDriveError(sheetsError(403, "PERMISSION_DENIED", disabled, SHEET_TABS_URL)).kind).toBe("fatal");
  });

  it("carries no retryAfterMs, because Drive documents no Retry-After at all", () => {
    // ⚠ Dead vocabulary for this provider. `Retry-After` is verified absent from both
    // the Resolve-errors and the Usage-limits pages, and every documented remedy is client-side
    // backoff — so **neither the plugin nor the runtime may depend on the field** for Drive. It is
    // extracted opportunistically if Google ever starts sending one; the assertion is that we do not
    // invent one when it does not.
    const outcome = classifyDriveError(driveError(429, "rateLimitExceeded"));
    expect(outcome.kind === "throttled" ? outcome.retryAfterMs : "not throttled").toBeUndefined();
  });

  it("⚠ and if one ever arrives, admits only a positive one — `Number(\"\") === 0` and 0 is a hot retry", () => {
    // The arm admitted
    // `seconds >= 0`, so an empty, blank or literally zero header became `retryAfterMs. the one
    // extracted value worse than extracting nothing, because the runtime then pauses the bucket
    // until *now* and `retry-policy.ts` answers `delayMs. Drive is verified never to send the
    // header, so this is about the **transport's** shape rather than the provider's —
    // and the two classifiers must not disagree about it.
    const throttledWith = (header: string) =>
      classifyDriveError(
        new HttpResponseError(
          { method: "GET", url: LIST_URL },
          toHttpResponse(
            429,
            { "content-type": "application/json", "retry-after": header },
            Buffer.from(JSON.stringify({ error: { errors: [{ reason: "rateLimitExceeded" }], code: 429 } })),
          ),
        ),
      );

    for (const header of ["0", "", "   ", "-5", "later"]) {
      const outcome = throttledWith(header);
      expect(outcome.kind, header).toBe("throttled");
      expect(outcome.kind === "throttled" ? outcome.retryAfterMs : "not throttled", header).toBeUndefined();
    }
    const honoured = throttledWith("30");
    expect(honoured.kind === "throttled" ? honoured.retryAfterMs : undefined).toBe(30_000);
  });

  it("⚠⚠ never throws, whatever the body's fields turn out to be typed as", () => {
    // A classifier is called from inside the runtime's `catch`, so a `TypeError` here does not fail
    // one read — it escapes `read()` and kills the whole refresh job without stamping
    // `last_read_failed_at`. Drive's arms only *compare* these values, so no body throws here today;
    // this pins the guard so that the next arm to reach for `message` is handed the type it says it
    // is. `sources/gmail/errors.ts` is where the same shape was live.
    const misshapen: readonly unknown[] = [
      { error: { code: 403, message: 42 } },
      { error: { code: 403, errors: "insufficientFilePermissions", message: "no" } },
      { error: { code: 403, errors: [{ reason: 7 }], message: "no" } },
      { error: { code: 404, errors: [null] } },
      { error: 403, error_description: 7 },
      [], 42, "a string body", null,
    ];

    for (const body of misshapen) {
      for (const url of [EXPORT_URL, METADATA_URL, LIST_URL]) {
        const outcome = classifyDriveError(
          new HttpResponseError(
            { method: "GET", url },
            toHttpResponse(403, { "content-type": "application/json" }, Buffer.from(JSON.stringify(body))),
          ),
        );
        const where = `${JSON.stringify(body)} @ ${url}`;
        expect(typeof outcome.kind, where).toBe("string");
        expect(outcome.reason, where).toEqual(expect.any(String));
      }
    }

    // ⚠ And a non-array `errors` is not read positionally: `"insufficientFilePermissions"[0]` is
    // `"i"`, so nothing here may be mistaken for a reason Drive sent.
    const notAnArray = classifyDriveError(
      new HttpResponseError(
        { method: "GET", url: METADATA_URL },
        toHttpResponse(
          403,
          { "content-type": "application/json" },
          Buffer.from(JSON.stringify({ error: { code: 403, errors: "insufficientFilePermissions" } })),
        ),
      ),
    );
    expect(notAnArray.kind).toBe("fatal");
  });

  it("maps 401 authError to credentialStale, which covers a scope problem too", () => {
    expect(classifyDriveError(driveError(401, "authError")).kind).toBe("credentialStale");
  });

  it("⚠⚠ makes any 403 on one object's content unretrievable, named or not [owner, 2026-08-07]", () => {
    // **The rule that replaced a list of names.** The first live Drive answered
    // `403 exportSizeLimitExceeded` on one document — which a named list covered — and
    // `403 cannotExportFile — This file cannot be exported by the user.` on the very next object,
    // which it did not. Neither string appears on any Drive page, so no amount of reading would have
    // completed the list; catching them one at a time means a release per new user, and until it
    // ships that user's Vault is dead.
    const live = classifyDriveError(driveError(403, "cannotExportFile", EXPORT_URL, "This file cannot be exported by the user."));
    expect(live.kind).toBe("unretrievable");
    expect(live.reason).toContain("This file cannot be exported by the user.");

    // A reason nobody has ever seen gets the same outcome, which is the whole point …
    for (const url of [EXPORT_URL, DOWNLOAD_URL, SHEET_VALUES_URL]) {
      expect(classifyDriveError(driveError(403, "somethingGoogleInventedLastTuesday", url)).kind, url).toBe("unretrievable");
    }
    // … and is **marked as unnamed**, so it can be found in `manifest_files.unretrievable_reason`
    // long after a log line has rotated away, and named deliberately.
    expect(classifyDriveError(driveError(403, "somethingGoogleInventedLastTuesday", EXPORT_URL)).reason).toContain(
      "unnamed reason",
    );
  });

  it("⚠⚠ keeps a 403 on a listing fatal — a refusal in a list is not a fact about an object", () => {
    // The boundary the positional rule may never blur. An enumeration we were refused would
    // otherwise produce either a Manifest full of objects marked undeliverable, or an empty one that
    // reconciliation is entitled to delete against.
    for (const reason of ["insufficientFilePermissions", "domainPolicy", "somethingNew"]) {
      expect(classifyDriveError(driveError(403, reason, LIST_URL)).kind, reason).toBe("fatal");
    }
    expect(classifyDriveError(driveError(403, "accessNotConfigured", "https://www.googleapis.com/drive/v3/about")).kind).toBe(
      "fatal",
    );
  });

  it("⚠⚠ makes a 403 domainPolicy fatal wherever it lands, because it is about the access", () => {
    // The refusal is
    // *"the domain administrators have disabled Drive apps"* — a statement about the Connection,
    // which no retry, no renewal and no per-object skip reaches. It was in `FORBIDDEN` until
    // 2026-08-07, and `FORBIDDEN` is gated on `object-metadata`, so the same body answered three
    // things by call site: `fatal` on a listing, `forbidden` on a `files.get`, and — the live
    // defect — `unretrievable` on a content request, which files a domain-wide refusal as a
    // property of somebody's file. The assertion is that the place no longer decides.
    for (const url of [LIST_URL, METADATA_URL, EXPORT_URL, DOWNLOAD_URL, SHEET_VALUES_URL, SHEET_TABS_URL]) {
      expect(classifyDriveError(driveError(403, "domainPolicy", url)).kind, url).toBe("fatal");
    }
  });

  it("⚠⚠ answers a named loss of access like itemGone on any request about one object", () => {
    // The person can no longer see the file, so the Vault
    // does not keep it and the read keeps its deletion permit. It was `forbidden` on a record and
    // `unretrievable` on content until 2026-09-23. A listing is still the Connection's problem —
    // see the listing test above.
    for (const reason of ["insufficientFilePermissions", "appNotAuthorizedToFile"]) {
      for (const url of [METADATA_URL, EXPORT_URL, DOWNLOAD_URL, SHEET_TABS_URL, SHEET_VALUES_URL]) {
        expect(classifyDriveError(driveError(403, reason, url)).kind, `${reason} ${url}`).toBe("itemGone");
      }
    }
    // And an unnamed one on a record is `fatal`, not a quiet skip: the positional rule widens nothing
    // outside the content path.
    expect(classifyDriveError(driveError(403, "somethingNew", METADATA_URL)).kind).toBe("fatal");
  });

  it("⚠⚠ files Sheets' 400 on one file as unretrievable at every Sheets call, the tab list included", () => {
    // Tested live 2026-09-23: Sheets answers these on a file
    // it will not open as a spreadsheet **even with a revoked token**, so they are about the file.
    const sheets400 = (url: string, status: string) =>
      new HttpResponseError(
        { method: "GET", url },
        toHttpResponse(
          400,
          { "content-type": "application/json" },
          Buffer.from(JSON.stringify({ error: { code: 400, message: "This operation is not supported for this document", status } })),
        ),
      );
    for (const status of ["INVALID_ARGUMENT", "FAILED_PRECONDITION"]) {
      for (const url of [SHEET_TABS_URL, SHEET_VALUES_URL]) {
        expect(classifyDriveError(sheets400(url, status)), `${status} ${url}`).toMatchObject({
          kind: "unretrievable",
          code: "refused_by_source",
        });
      }
    }
    // Only Sheets, only these two: Drive's own `400` on a record, and any other Sheets `400` on the
    // tab list, stay `fatal`.
    expect(classifyDriveError(driveError(400, "badRequest", METADATA_URL)).kind).toBe("fatal");
    expect(classifyDriveError(sheets400(SHEET_TABS_URL, "OUT_OF_RANGE")).kind).toBe("fatal");
  });

  it("⚠ leaves the Sheets API being disabled in the project fatal, because it fails the tab list", () => {
    // The refusal the new default must not swallow. It is not about one spreadsheet — it fails every
    // Sheets call — and it is caught by *place* rather than by a reason string nobody has captured:
    // `DriveRead.#fetch` asks for the tab list before it asks for any values, so such a refusal
    // always lands on `object-metadata` and never on the content rule.
    const disabled = classifyDriveError(
      driveError(403, "accessNotConfigured", SHEET_TABS_URL, "Google Sheets API has not been used in project 123 before or it is disabled."),
    );
    expect(disabled.kind).toBe("fatal");
  });

  it("⚠ names the reasons it knows, and the verdict is the only half a Device sees", () => {
    // The names survive the positional rule, and they now change the **words** rather than the
    // outcome: a person is told *why*, from a closed set the wire carries, and never in Google's own
    // sentence. `too_large` is the only verdict that tells somebody to go and split
    // a document, so only a size refusal may claim it.
    const tooLarge = classifyDriveError(driveError(403, "exportSizeLimitExceeded", EXPORT_URL, "This file is too large to be exported."));
    expect(tooLarge).toMatchObject({ kind: "unretrievable", code: "too_large" });

    for (const reason of ["cannotExportFile", "fileNotExportable", "fileNotDownloadable", "whoKnows"]) {
      const outcome = classifyDriveError(driveError(403, reason, EXPORT_URL));
      expect(outcome.kind === "unretrievable" ? outcome.code : outcome.kind, reason).toBe("refused_by_source");
    }
  });

  it("⚠ the abuse refusal is handled without anybody having named it", () => {
    // Drive documents in prose that a file flagged as harmful is *"restricted to owner-only
    // downloads"* unless `acknowledgeAbuse=true`, and this Source never sets it — so the condition is
    // real and reachable. No page names the reason string. Under the named-list design it fell to `fatal` and killed the whole
    // Connection; under the positional rule it is handled correctly, sight unseen, whatever it turns
    // out to be called. **That is the clearest thing the rule bought.**
    for (const guess of ["cannotDownloadAbusiveFile", "abuse"]) {
      expect(classifyDriveError(driveError(403, guess, DOWNLOAD_URL)).kind, guess).toBe("unretrievable");
    }
  });

  it("maps 404 to itemGone, which is still not a deletion", () => {
    // `404` cannot tell *deleted* from *no longer shared with us*, and `itemGone` skips
    // without downgrading coverage. The removal still happens through a complete read.
    expect(classifyDriveError(driveError(404, "notFound")).kind).toBe("itemGone");
  });

  it("⚠ maps 400 badRequest to fatal, and can no longer answer cursorInvalid at all", () => {
    // The `cursorInvalid` arm this test used to assert fired on `changes.list` alone, and was
    // labelled *defensive* because Drive states flatly that *"the page token doesn't expire"* and
    // documents no invalid-cursor condition at all. It is gone twice over: this Source
    // polls no change log and stores no position, so there is nothing to invalidate and nothing to
    // re-invoke. A `400` is now what it always was on every other path — a malformed `q`, a mask
    // naming a field that does not exist, a cross-account id — none of which a retry cures.
    expect(classifyDriveError(driveError(400, "badRequest")).kind).toBe("fatal");
    expect(classifyDriveError(driveError(400, "badRequest", "https://www.googleapis.com/drive/v3/changes?pageToken=x")).kind).toBe(
      "fatal",
    );
    expect(classifyDriveError(driveError(400, "invalidParameter", LIST_URL, "Invalid field selection sharedWithMe")).kind).toBe(
      "fatal",
    );
  });

  it("maps 5xx to retry and everything it does not recognise to fatal", () => {
    for (const status of [500, 502, 503, 504]) expect(classifyDriveError(driveError(status, "backendError")).kind).toBe("retry");
    // `insufficientPermissions` without the *File* is real in the wild and **undocumented for
    // Drive**, so it is not treated as contractual.
    expect(classifyDriveError(driveError(403, "insufficientPermissions")).kind).toBe("fatal");
    expect(classifyDriveError(new Error("a socket died")).kind).toBe("fatal");
  });

  it("recognises the token endpoint's flat envelope, which is not Drive's", () => {
    const invalidGrant = new HttpResponseError(
      { method: "POST", url: "https://oauth2.googleapis.com/token" },
      toHttpResponse(400, {}, Buffer.from(JSON.stringify({ error: "invalid_grant", error_description: "Token revoked" }))),
    );
    expect(classifyDriveError(invalidGrant).kind).toBe("needsReconnect");
  });

});

/**
 * ⚠⚠ **What replaced the cursor**, and the tests that used to live here.
 *
 * This block held five assertions about Drive's `driveId → token` map — its round trip, its
 * *present but tokenless* arm, its refusal of anything unparseable, its 64 KiB bound. All five are
 * gone with `cursor.ts`, because a census Source stores no position: it re-derives the corpus from
 * the provider on every read. What carries the same weight now is the **version**, and
 * it is a sharper thing to get wrong — a cursor that was wrong produced an expensive re-crawl, and a
 * version that is wrong produces a file that is **silently stale forever**.
 */
describe("the version, which is what a stored cursor used to be", () => {
  const AT_NINE = "2026-08-05T09:00:00.000Z";
  const SEGMENTS = ["google_drive", "My Drive", "Work", "Q3 plan__doc-q3.md"];

  it("is stable for an object nothing has happened to", () => {
    // The whole census rests on this: two reads of an unchanged Drive must compare **equal**, or
    // every pulse re-fetches the corpus and the census has bought nothing.
    expect(driveObjectVersion(AT_NINE, SEGMENTS)).toBe(driveObjectVersion(AT_NINE, [...SEGMENTS]));
  });

  it("moves when the content moves, which is what `modifiedTime` answers", () => {
    expect(driveObjectVersion("2026-08-06T09:00:00.000Z", SEGMENTS)).not.toBe(driveObjectVersion(AT_NINE, SEGMENTS));
  });

  it("⚠⚠ moves when only the **path** moves, which `modifiedTime` alone never does", () => {
    // Which both name the version as *"`modifiedTime`. A version is a promise about **the file the Normalizer would produce**,
    // and a `VaultFile` is a path as well as content — so a renamed folder, a renamed shared drive, a
    // renamed tab or a file that moves between two `paths.ts` arms all re-path a file whose
    // `modifiedTime` Drive never touches. Under `modifiedTime` alone that file would never be fetched
    // again and its Vault path would be wrong forever, silently, which is the exact failure
    // `CensusEntry`'s law forbids: *a version may over-report change; it must never under-report it.*
    const renamedFolder = ["google_drive", "My Drive", "Work 2026", "Q3 plan__doc-q3.md"];
    const movedToSharedWithMe = ["google_drive", "Shared with me", "Q3 plan__doc-q3.md"];

    expect(driveObjectVersion(AT_NINE, renamedFolder)).not.toBe(driveObjectVersion(AT_NINE, SEGMENTS));
    expect(driveObjectVersion(AT_NINE, movedToSharedWithMe)).not.toBe(driveObjectVersion(AT_NINE, SEGMENTS));
  });

  it("keeps two segment lists that would join to the same string apart", () => {
    // A digest of `segments.join(sep)` is only a digest of the *list* if `sep` cannot occur in a
    // segment — and these segments are **raw**, because `paths.ts` deliberately leaves sanitising to
    // the Exporter. Both of the separators somebody would reach for first are refuted here: a `/`
    // collides on the first pair and a space on the second, so only a byte a Drive title cannot hold
    // survives. Two objects sharing a version is the failure the whole census cannot see.
    expect(driveObjectVersion(AT_NINE, ["a/b", "c"])).not.toBe(driveObjectVersion(AT_NINE, ["a", "b/c"]));
    expect(driveObjectVersion(AT_NINE, ["a b", "c"])).not.toBe(driveObjectVersion(AT_NINE, ["a", "b c"]));
  });

  it("is short enough to store on every row of a large Drive, and names the time in clear", () => {
    // Opaque to the runtime, which compares it for inequality and nothing else — but a value a person
    // can partly read is a value a person can debug, so the timestamp stays in front of the digest.
    const version = driveObjectVersion(AT_NINE, SEGMENTS);
    expect(version.startsWith(AT_NINE)).toBe(true);
    expect(version.length).toBeLessThan(48);
    // A file with no `modifiedTime` still gets a version rather than an empty string, so the diff
    // never compares two absences equal for two different objects.
    expect(driveObjectVersion(undefined, SEGMENTS)).not.toBe(driveObjectVersion(undefined, ["google_drive", "other.md"]));
  });
});

describe("the two strings that carry identity between the Extractor and the Exporter", () => {
  it("splits a bare file id and a compound tab id", () => {
    // `~` is load-bearing: it is the only compound separator absent from `path-rules.ts`'s `ILLEGAL`
    // set, so the stored id and the token in the path are the same string.
    expect(splitSourceObjectId("1BxiMVs0XRA5nFMd")).toEqual({ fileId: "1BxiMVs0XRA5nFMd", sheetId: undefined });
    expect(splitSourceObjectId("1BxiMVs0XRA5nFMd~1846273950")).toEqual({
      fileId: "1BxiMVs0XRA5nFMd",
      sheetId: 1846273950,
    });
    expect(splitSourceObjectId("1BxiMVs0XRA5nFMd~notanumber")).toEqual({ fileId: "1BxiMVs0XRA5nFMd", sheetId: "notanumber" });
    expect(splitSourceObjectId("1BxiMVs0XRA5nFMd~a~b,c/Бюджет")).toEqual({ fileId: "1BxiMVs0XRA5nFMd", sheetId: "a~b,c/Бюджет" });
  });

  it("escapes a quote into a Drive `q` literal rather than trusting what it was handed", () => {
    // ⚠ The comment this replaces argued from the wrong premise: *"Drive ids contain no `'`"* is
    // true of ids and irrelevant to `childrenQuery`, which is handed **whatever arrived in `?node`**.
    // `connections.controller.ts` refuses quotes, backslashes, whitespace, control characters and
    // anything over 512 bytes at the edge, so this is defence in depth — but a value is escaped by
    // the function that knows the grammar, not by a validator two modules away that the next route
    // could forget to reuse.
    expect(childrenQuery("0Bwork")).toBe("'0Bwork' in parents and trashed = false");
    expect(childrenQuery("a' or name contains 'x")).toBe("'a\\' or name contains \\'x' in parents and trashed = false");
    // The backslash first, so an escape cannot be smuggled in by escaping the escape.
    expect(driveQueryLiteral("a\\'b")).toBe("'a\\\\\\'b'");
    // The mime type is a constant of ours and needs none of this; it goes through the same function
    // so there is one way to write a literal in this file rather than two.
    expect(folderQuery("application/vnd.google-apps.folder")).toBe(
      "mimeType = 'application/vnd.google-apps.folder' and trashed = false",
    );
  });

  it("quotes an A1 range so a tab called `Sheet!1` still names one tab", () => {
    expect(a1Range("Q3")).toBe("'Q3'");
    expect(a1Range("Sheet!1")).toBe("'Sheet!1'");
    expect(a1Range("Q3 'draft'")).toBe("'Q3 ''draft'''");
  });

  it("serialises a tab as CSV that parses, preserving the text format", () => {
    expect(toCsv([["a", "b"], ["1", "2"]])).toBe("a,b\r\n1,2");
    expect(toCsv([['say "hi"', "a,b", "line\nbreak"]])).toBe('"say ""hi""","a,b","line\nbreak"');
    expect(toCsv([])).toBe("");
  });
});
