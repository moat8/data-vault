import { describe, expect, it, vi } from "vitest";
import { sourceInstallGuideSchema } from "@moat8/contract";
import { Exporter } from "../src/modules/export/exporter.js";
import { BudgetNotDeclared } from "../src/modules/ingestion/request-budget.js";
import { ObjectReadFailure } from "../src/modules/ingestion/source-outcome.js";
import { InvalidExperimentalOff, SourceCatalog } from "../src/modules/ingestion/source-catalog.js";
import type { CensusExtractor } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import { classifyZoomError } from "../src/modules/ingestion/sources/zoom/errors.js";
import { zoomVersion } from "../src/modules/ingestion/sources/zoom/extractor.js";
import { defineZoomSource, zoomSource } from "../src/modules/ingestion/sources/zoom/native-source.js";
import { cuesOf, type ZoomMeetingRaw } from "../src/modules/ingestion/sources/zoom/normalizer.js";
import { ZOOM } from "../src/modules/ingestion/sources/zoom/zoom.js";
import { zoomSourceObjectId, type ZoomMeeting } from "../src/modules/ingestion/sources/zoom/zoom-api.js";
import { HttpResponseError, ResponseTooLarge, toHttpResponse, type HttpRequest, type HttpResponse } from "../src/modules/ingestion/transport.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { expectGoldenFile } from "./support/golden.js";

/** Shapes as the live probe of 2026-11-10 saw them (research 2026-11-10-zoom-api.md §10); content invented. */
const USER = { id: "zUsr4kQ9bT2x", email: "amelia@example.test", created_at: "2026-09-20T08:00:00Z" };
const NOW = Date.parse("2026-11-10T15:00:00Z");
const DOWNLOAD = "https://zoom.us/rec/download/aB3dE5";
const SIGNED = "https://ssrweb.zoom.us/replay04/2026/11/10/transcript.vtt?Policy=x&Signature=y";
const VTT = "WEBVTT\n\n1\n00:00:01.240 --> 00:00:04.100\nAmelia Hart: Добрый день, начинаем.\n\n2\n00:00:05.000 --> 00:00:07.900\nBen Okafor: Agreed —\nship it Friday.\n\n3\n00:00:09.000 --> 00:00:10.000\nnobody named\n";
const MEETING = {
  uuid: "kq3/xYZ+ab==", id: 81234567890, topic: "Weekly sync", start_time: "2026-11-10T13:26:03Z", duration: 30,
  recording_files: [
    { id: "f-mp4", file_type: "MP4", status: "completed", file_size: 9_000_000, recording_start: "2026-11-10T13:26:05Z", recording_end: "2026-11-10T13:56:00Z", download_url: "https://zoom.us/rec/download/mp4" },
    { id: "f-vtt", file_type: "TRANSCRIPT", status: "completed", file_size: 2_048, recording_start: "2026-11-10T13:26:05Z", recording_end: "2026-11-10T13:56:00Z", download_url: DOWNLOAD },
    { file_type: "TIMELINE", download_url: "https://zoom.us/rec/download/tl" },
  ],
};
const ID = "2026-11-10_kq3/xYZ+ab==";
const CONTEXT = { config: {}, connectionId: "connection", cursor: undefined, pathName: "Zoom 1", mode: "full" as const, providerAccountId: USER.id };

function reply(body: unknown, status = 200, headers: Record<string, string> = {}): HttpResponse {
  return toHttpResponse(status, headers, new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)));
}

/** A session whose transport answers like Zoom: `routes` may override any URL; ≥300 throws as the real transport does. */
function fixture(routes: (url: URL) => HttpResponse | Error | undefined = () => undefined) {
  const send = vi.fn(async (request: HttpRequest) => {
    const url = new URL(request.url);
    const answered = routes(url) ?? defaults(url);
    if (answered instanceof Error) throw answered;
    if (answered.status >= 300) throw new HttpResponseError(request, answered);
    return answered;
  });
  const incomplete = vi.fn();
  const session = { http: () => ({ send }), signal: new AbortController().signal, markIncomplete: incomplete } as unknown as SourceSession;
  return { send, session, incomplete };
}
function defaults(url: URL): HttpResponse {
  if (url.href === DOWNLOAD) return reply("", 302, { location: SIGNED });
  if (url.href === SIGNED) return reply(VTT);
  if (url.pathname === "/v2/users/me") return reply(USER);
  if (url.pathname === "/v2/users/me/recordings") {
    const from = url.searchParams.get("from")!;
    const to = url.searchParams.get("to")!;
    const inside = from <= MEETING.start_time.slice(0, 10) && MEETING.start_time.slice(0, 10) <= to;
    return reply({ from, to, meetings: inside ? [MEETING] : [], next_page_token: "" });
  }
  throw new Error(`unexpected fixture route ${url.href}`);
}
const source = defineZoomSource(undefined, undefined, () => NOW);
const extractor = source.extractor as CensusExtractor<Record<string, never>, ZoomMeetingRaw>;
async function census(session: SourceSession) {
  const entries = [];
  for await (const entry of (await extractor.census(session, CONTEXT))!) entries.push(entry);
  return entries;
}
const fetch = (session: SourceSession, sourceObjectId = ID) => extractor.fetchObject(session, CONTEXT, { sourceObjectId, kind: "meeting" });

describe("native Zoom declarations", () => {
  it("registers once, natively, and naming it in the OFF switch refuses the boot", () => {
    const boot = (off: string[]) => {
      const registry = new SourceRegistry();
      const catalog = new SourceCatalog({ config: { fixtureSourceEnabled: false, vendoredSourcesEnabled: false, experimentalSourcesOff: off, converterSocketPath: "/nonexistent/converter.sock" } } as unknown as ConfigService, registry);
      catalog.onModuleInit();
      return { registry, catalog };
    };
    const { registry, catalog } = boot([]);
    expect(registry.require("zoom").extractor).toBe(zoomSource.extractor);
    expect(catalog.vendoredSourceTypes).not.toContain("zoom");
    const entry = catalog.describe({ hasOauthClient: () => true, publicOrigin: new URL("https://vault.example") }).find((row) => row.sourceType === "zoom");
    expect(entry).toMatchObject({ available: true, experimental: false });
    expect(() => boot(["zoom"])).toThrow(InvalidExperimentalOff);
  });
  it("keeps the BYOC OAuth contract and asks only for the two scopes it reads with; adds only the two measured download hosts", () => {
    expect(zoomSource.authKind).toEqual(ZOOM.authKind);
    expect(zoomSource.authKind).toMatchObject({ kind: "oauth2-refresh", oauthClient: { from: "connection" }, tokenEndpointClientAuth: "basic", apiHosts: ["api.zoom.us", "zoom.us", "ssrweb.zoom.us"] });
    if (zoomSource.authKind.kind !== "oauth2-refresh") throw new Error("unreachable");
    expect(zoomSource.authKind.scopes).toEqual(["user:read:user", "cloud_recording:read:list_user_recordings"]);
    const scopeStep = zoomSource.display.install?.steps.find((step) => step.copyable !== null);
    expect(scopeStep?.copyable).toBe(zoomSource.authKind.scopes.join(" "));
    expect(Object.keys(zoomSource.budget).sort()).toEqual(["api.zoom.us", "ssrweb.zoom.us", "zoom.us"]);
    expect(zoomSource).toMatchObject({ experimental: false, enumeration: { kind: "census" }, prepare: "byObject", selection: null, display: { accountNameInPaths: true } });
    expect(() => new SourceRegistry().register(zoomSource)).not.toThrow();
    expect(sourceInstallGuideSchema.parse(zoomSource.display.install).steps).toHaveLength(6);
  });
  it("names the account by /users/me", async () => {
    const { session } = fixture();
    await expect(zoomSource.providerAccount!(session)).resolves.toEqual({ account: USER.id, credentialOwner: null, accountName: USER.email });
  });
});

describe("the census", () => {
  it("walks 28-day windows back to the user's creation and lists each recorded meeting once", async () => {
    const { session, send, incomplete } = fixture();
    const entries = await census(session);
    expect(entries).toEqual([{ sourceObjectId: ID, kind: "meeting", version: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
    const windows = send.mock.calls.map(([request]) => new URL(request.url)).filter((url) => url.pathname.endsWith("/recordings"));
    expect(windows.map((url) => [url.searchParams.get("from"), url.searchParams.get("to")])).toEqual([
      ["2026-10-15", "2026-11-11"], ["2026-09-20", "2026-10-14"],
    ]);
    expect(incomplete).not.toHaveBeenCalled();
    expect(send.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
  });
  it("drops a listed item with no recording file without voiding the walk", async () => {
    const bare = fixture((url) => url.pathname.endsWith("/recordings") && url.searchParams.get("to") === "2026-11-11"
      ? reply({ meetings: [MEETING, { ...MEETING, uuid: "empty==", recording_files: [] }, { ...MEETING, uuid: "missing==", recording_files: undefined }, { ...MEETING, uuid: "untyped==", recording_files: [{ id: "x" }] }] })
      : undefined);
    expect((await census(bare.session)).map((entry) => entry.sourceObjectId)).toEqual([ID]);
    expect(bare.incomplete.mock.calls.join("\n")).not.toMatch(/no usable uuid/);
  });
  it("follows next_page_token and refuses a repeated one", async () => {
    let page = 0;
    const paged = fixture((url) => url.pathname.endsWith("/recordings") && url.searchParams.get("to") === "2026-11-11"
      ? reply({ from: url.searchParams.get("from"), meetings: page++ === 0 ? [MEETING] : [{ ...MEETING, uuid: "second==" }], next_page_token: page === 1 ? "t1" : "" })
      : undefined);
    expect((await census(paged.session)).map((entry) => entry.sourceObjectId)).toEqual([ID, "2026-11-10_second=="]);
    const looping = fixture((url) => url.pathname.endsWith("/recordings") ? reply({ meetings: [], next_page_token: "same" }) : undefined);
    await expect(census(looping.session)).rejects.toThrow(/pagination/);
  });
  it("voids itself on a silently narrowed window, an unusable item, or an empty answer", async () => {
    const narrowed = fixture((url) => url.pathname.endsWith("/recordings") && url.searchParams.get("to") === "2026-11-11" ? reply({ from: "2026-11-01", meetings: [MEETING, { topic: "no uuid" }] }) : undefined);
    await census(narrowed.session);
    expect(narrowed.incomplete.mock.calls.map(([reason]) => reason).join("\n")).toMatch(/window than asked[\s\S]*no usable uuid/);
    const cut = fixture((url) => url.pathname.endsWith("/recordings") && url.searchParams.get("to") === "2026-11-11" ? reply({ from: url.searchParams.get("from"), to: "2026-11-10", meetings: [MEETING] }) : undefined);
    await census(cut.session);
    expect(cut.incomplete).toHaveBeenCalledWith(expect.stringMatching(/window than asked/));
    const empty = fixture((url) => url.pathname.endsWith("/recordings") ? reply({ meetings: [] }) : undefined);
    expect(await census(empty.session)).toEqual([]);
    expect(empty.incomplete).toHaveBeenCalledWith(expect.stringMatching(/no cloud recording/));
  });
  it("refuses a token that now belongs to another Zoom user", async () => {
    const other = fixture((url) => url.pathname === "/v2/users/me" ? reply({ ...USER, id: "someoneElse" }) : undefined);
    await expect(census(other.session)).rejects.toThrow(/different account/);
  });
  it("versions what the file is made of: not file order or download links, but a finished transcript", () => {
    const meeting: ZoomMeeting = { uuid: "u", topic: "t", startTime: "2026-11-10T13:26:03.000Z", duration: 30, files: [{ fileType: "MP4", id: "a" }, { fileType: "TRANSCRIPT", id: "b", status: "processing" }] };
    expect(zoomVersion({ ...meeting, files: [...meeting.files].reverse() })).toBe(zoomVersion(meeting));
    expect(zoomVersion({ ...meeting, files: [meeting.files[0]!, { fileType: "TRANSCRIPT", id: "b", status: "completed" }] })).not.toBe(zoomVersion(meeting));
    expect(zoomSourceObjectId(meeting)).toBe("2026-11-10_u");
  });
});

describe("one meeting", () => {
  it("re-lists the meeting's day and downloads the transcript through Zoom's redirect", async () => {
    const { session, send } = fixture();
    const entity = await fetch(session);
    expect(entity.raw.transcript).toEqual({ state: "present", vtts: [VTT] });
    const listing = new URL(send.mock.calls[0]![0].url);
    expect([listing.searchParams.get("from"), listing.searchParams.get("to")]).toEqual(["2026-11-09", "2026-11-11"]);
    expect(send.mock.calls.map(([request]) => request.url).slice(1)).toEqual([DOWNLOAD, SIGNED]);
    expect(send.mock.calls.some(([request]) => request.url.includes("mp4"))).toBe(false);
  });
  it.each([
    ["no TRANSCRIPT file", { ...MEETING, recording_files: [MEETING.recording_files[0]] }, "none"],
    ["a transcript still processing", { ...MEETING, recording_files: [{ ...MEETING.recording_files[1], status: "processing" }] }, "processing"],
    ["one of two parts still processing", { ...MEETING, recording_files: [MEETING.recording_files[1], { ...MEETING.recording_files[1], id: "f-vtt-2", status: "processing" }] }, "processing"],
  ])("lands the meeting file with %s", async (_case, meeting, state) => {
    const { session } = fixture((url) => url.pathname.endsWith("/recordings") ? reply({ meetings: [meeting] }) : undefined);
    expect((await fetch(session)).raw.transcript.state).toBe(state);
  });
  it.each([
    ["a download host Moat8 does not list", MEETING, new BudgetNotDeclared("us06web.zoom.us", ["api.zoom.us"]), "unretrievable"],
    ["a login page instead of WebVTT", MEETING, reply("<html><title>Sign in</title></html>"), "forbidden"],
    ["a 403 on the file", MEETING, reply({ status: false, errorCode: 124 }, 403), "forbidden"],
    ["a completed transcript with no download_url", { ...MEETING, recording_files: [{ ...MEETING.recording_files[1], download_url: undefined }] }, undefined, "forbidden"],
    ["a malformed download_url", { ...MEETING, recording_files: [{ ...MEETING.recording_files[1], download_url: "https://[zoom" }] }, undefined, "forbidden"],
    ["a malformed redirect", MEETING, reply("", 302, { location: "https://[zoom" }), "forbidden"],
  ])("skips the meeting, so its previous file stays, on %s", async (_case, meeting, download, kind) => {
    const { session } = fixture((url) => {
      if (url.pathname.endsWith("/recordings")) return reply({ meetings: [meeting] });
      return url.href === DOWNLOAD ? download : undefined;
    });
    const error = await fetch(session).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classifyZoomError(error).kind).toBe(kind);
  });
  it("downloads every TRANSCRIPT part in recording order and heads each part", async () => {
    const PART2 = "WEBVTT\n\n1\n00:00:02.000 --> 00:00:03.000\nBen Okafor: Back again.\n";
    // Listed first and with the lower id, but recorded later: the start decides.
    const later = { ...MEETING.recording_files[1], id: "a-vtt", recording_start: "2026-11-10T13:40:00Z", download_url: "https://zoom.us/rec/download/part2" };
    const { session } = fixture((url) => {
      if (url.pathname.endsWith("/recordings")) return reply({ meetings: [{ ...MEETING, recording_files: [later, MEETING.recording_files[1]] }] });
      return url.href === later.download_url ? reply(PART2) : undefined;
    });
    const entity = await fetch(session);
    expect(entity.raw.transcript).toEqual({ state: "present", vtts: [VTT, PART2] });
    const text = new TextDecoder().decode(zoomSource.normalizer(entity)[0]!.content);
    expect(text).toMatch(/## Transcript\n\n### Part 1\n\n\[00:00:01\] \*\*Amelia Hart:\*\*[\s\S]*\n\n### Part 2\n\n\[00:00:02\] \*\*Ben Okafor:\*\* Back again\.\n$/);
  });
  it("throws what is about the whole read, wrapped, so the runtime renews or retries", async () => {
    const stale = fixture((url) => url.href === SIGNED ? reply({ code: 124 }, 401) : undefined);
    const error = await fetch(stale.session).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classifyZoomError(error).kind).toBe("credentialStale");
  });
  it("answers itemGone for a meeting no longer listed, or an id it could not have made", async () => {
    const gone = fixture((url) => url.pathname.endsWith("/recordings") ? reply({ meetings: [] }) : undefined);
    expect(classifyZoomError(await fetch(gone.session).catch((caught: unknown) => caught)).kind).toBe("itemGone");
    expect(classifyZoomError(await fetch(gone.session, "not-an-id").catch((caught: unknown) => caught)).kind).toBe("itemGone");
  });
  it("does not call a meeting gone when Zoom narrowed the day's window", async () => {
    const narrowed = fixture((url) => url.pathname.endsWith("/recordings") ? reply({ from: "2026-11-10", meetings: [] }) : undefined);
    expect(classifyZoomError(await fetch(narrowed.session).catch((caught: unknown) => caught)).kind).toBe("forbidden");
  });
  it("never sends the token over plain http, wherever a redirect points", async () => {
    const { session, send } = fixture((url) => url.href === DOWNLOAD ? reply("", 302, { location: "http://ssrweb.zoom.us/x.vtt" }) : undefined);
    expect(classifyZoomError(await fetch(session).catch((caught: unknown) => caught)).kind).toBe("forbidden");
    // The fake origin here is the https API origin, so no http: request is expected at all.
    expect(send.mock.calls.map(([request]) => new URL(request.url).protocol)).not.toContain("http:");
  });
});

describe("the classifier", () => {
  const request = { method: "GET" as const, url: "https://api.zoom.us/v2/users/me" };
  it.each([
    [401, "credentialStale"], [429, "throttled"], [500, "retry"], [403, "forbidden"], [404, "forbidden"], [400, "fatal"],
  ])("maps HTTP %i to %s", (status, kind) => {
    expect(classifyZoomError(new HttpResponseError(request, reply({}, status))).kind).toBe(kind);
  });
  it("honours Retry-After and keeps an oversized file to that one object", () => {
    expect(classifyZoomError(new HttpResponseError(request, reply({}, 429, { "retry-after": "7" })))).toMatchObject({ retryAfterMs: 7_000 });
    expect(classifyZoomError(new ResponseTooLarge(1))).toMatchObject({ kind: "unretrievable", code: "too_large" });
    expect(classifyZoomError(new Error("unknown")).kind).toBe("fatal");
  });
});

describe("the file", () => {
  const meeting: ZoomMeeting = {
    uuid: MEETING.uuid, topic: MEETING.topic, startTime: "2026-11-10T13:26:03.000Z", duration: 30,
    files: [{ fileType: "TRANSCRIPT", id: "f-vtt", status: "completed" }, { fileType: "MP4", id: "f-mp4", status: "completed" }, { fileType: "TIMELINE" }],
  };
  const raw: ZoomMeetingRaw = { account: USER.id, connectionName: "Zoom 1", meeting, transcript: { state: "present", vtts: [VTT] } };
  const entity = (over: Partial<ZoomMeetingRaw> = {}) => ({
    stableId: ID as never, sourceType: "zoom", title: MEETING.topic, kind: "meeting", contentAt: new Date(meeting.startTime),
    breadcrumbs: [], sourceUrl: undefined, body: undefined, raw: { ...raw, ...over },
  });
  it("renders the golden meeting through the real Exporter", () => {
    expectGoldenFile("meeting", zoomSource, entity());
  });
  it("keeps the experimental account folder and carries the id token in the leaf", () => {
    const files = new Exporter().export(entity({ meeting: { ...meeting, topic: "Plan / Review" } }), zoomSource.normalizer);
    expect(files[0]!.object.path).toMatch(/^zoom\/Zoom 1__zUsr4kQ9bT2x\/2026\/11\/Plan _ Review__2026-11-10_kq3.xYZ\+ab==\.md$/);
  });
  it("marks a missing transcript in one line", () => {
    const text = (state: "none" | "processing") => new TextDecoder().decode(zoomSource.normalizer(entity({ transcript: { state } }))[0]!.content);
    expect(text("none")).toContain("_Zoom made no audio transcript for this recording._");
    expect(text("processing")).toContain("_Zoom has not finished the transcript yet._");
  });
  it("reads Zoom's WebVTT: BOM, CRLF, speakers, joined lines, an unnamed cue", () => {
    expect(cuesOf(`﻿${VTT.replace(/\n/g, "\r\n")}`)).toEqual([
      { at: "00:00:01", speaker: "Amelia Hart", text: "Добрый день, начинаем." },
      { at: "00:00:05", speaker: "Ben Okafor", text: "Agreed — ship it Friday." },
      { at: "00:00:09", text: "nobody named" },
    ]);
  });
});
