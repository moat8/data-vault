import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { defineFirefliesSource } from "../src/modules/ingestion/sources/fireflies/fireflies.js";
import {
  FirefliesApi,
  FirefliesApiError,
  FirefliesResponseUnreadable,
} from "../src/modules/ingestion/sources/fireflies/fireflies-api.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import {
  FAKE_FIREFLIES_API_KEY,
  FAKE_FIREFLIES_LEAKED_EMAIL,
  FAKE_FIREFLIES_USER,
  type FakeFireflies,
  firefliesError,
  startFakeFireflies,
} from "./support/fake-fireflies.js";
import { GOLDEN_DATE, GOLDEN_MEETING_ID, aFirefliesMeeting } from "./support/fireflies-meeting.js";

/**
 * **The GraphQL client against the fake Fireflies**: one `POST` per
 * operation, the `errors[]` envelope thrown before `data` is read, and a `2xx` it cannot read refused.
 */

let fake: FakeFireflies;
let api: FirefliesApi;

beforeAll(async () => {
  fake = await startFakeFireflies();
});

afterAll(async () => {
  await fake.close();
});

beforeEach(() => {
  fake.reset();
  const plugin = defineFirefliesSource(fake.endpoints);
  const session = new RuntimeSourceSession({
    sourceType: "fireflies",
    connectionId: "018f5b3c-0000-7000-8000-00000000f001",
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [fake.host], authorize: tokenAuthorizer(plugin.authKind, FAKE_FIREFLIES_API_KEY) }),
  });
  api = new FirefliesApi(session, fake.endpoints);
});

const TO_DATE = "2026-09-30T10:00:00.000Z";

describe("the request [spec §9]", () => {
  it("is one POST of {query, variables}, JSON both ways, signed with the pasted key as Bearer", async () => {
    await api.user();

    expect(fake.requests).toHaveLength(1);
    const [request] = fake.requests;
    expect(request).toMatchObject({
      method: "POST",
      operation: "user",
      key: FAKE_FIREFLIES_API_KEY,
      headers: { "content-type": "application/json", accept: "application/json" },
      variables: {},
    });
  });

  it("asks the listing for toDate, limit and skip and nothing else", async () => {
    await api.transcripts({ toDate: TO_DATE, limit: 50, skip: 100 });

    expect(fake.requests[0]?.variables).toEqual({ toDate: TO_DATE, limit: 50, skip: 100 });
    expect(fake.requests[0]?.query).not.toContain("sentences");
    expect(fake.requests[0]?.query).not.toContain("mine");
  });

  it("asks one meeting by id with its sentences and summary, and the light re-read without them", async () => {
    fake.add(aFirefliesMeeting());

    await api.transcript(GOLDEN_MEETING_ID);
    await api.listedTranscript(GOLDEN_MEETING_ID);

    expect(fake.requests.map((request) => request.variables)).toEqual([{ id: GOLDEN_MEETING_ID }, { id: GOLDEN_MEETING_ID }]);
    expect(fake.fetchCallsOf(GOLDEN_MEETING_ID)).toEqual(["full ok", "light ok"]);
  });
});

describe("the answer", () => {
  it("user() is the key's owner", async () => {
    await expect(api.user()).resolves.toEqual(FAKE_FIREFLIES_USER);
  });

  it("transcripts() is one page, newest first, without the parts", async () => {
    fake.add(aFirefliesMeeting({ id: "older", date: GOLDEN_DATE - 1 }));
    fake.add(aFirefliesMeeting({ id: "newer", date: GOLDEN_DATE }));

    const page = await api.transcripts({ toDate: TO_DATE, limit: 50, skip: 0 });

    expect(page.map((item) => item?.id)).toEqual(["newer", "older"]);
    expect(page[0]).not.toHaveProperty("sentences");
  });

  it("transcript(id) is the meeting with both parts", async () => {
    const meeting = aFirefliesMeeting();
    fake.add(meeting);

    const { listedAt: _listedAt, ...answered } = meeting;
    await expect(api.transcript(GOLDEN_MEETING_ID)).resolves.toEqual(answered);
  });

  it("transcript(id) answering null is null", async () => {
    fake.answerOnce(() => true, { status: 200, contentType: "application/json", body: JSON.stringify({ data: { transcript: null } }) });

    await expect(api.transcript(GOLDEN_MEETING_ID)).resolves.toBeNull();
  });
});

describe("⚠ every error inside a 200 [spec §8, §9]", () => {
  it("throws the first errors[] entry's code, status and retryAfter — and never its message", async () => {
    fake.answerOnce(() => true, firefliesError("too_many_requests", 429, { retryAfter: 1_790_000_000_000 }));

    const error = await api.transcripts({ toDate: TO_DATE, limit: 50, skip: 0 }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(FirefliesApiError);
    expect(error).toMatchObject({ operation: "transcripts", code: "too_many_requests", status: 429, retryAfter: 1_790_000_000_000 });
    expect((error as Error).message).not.toContain(FAKE_FIREFLIES_LEAKED_EMAIL);
  });

  it("does not hand on data that arrives beside errors", async () => {
    fake.add(aFirefliesMeeting());
    const body = JSON.parse(firefliesError("paid_required", 403).body) as object;
    fake.answerOnce(() => true, {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...body, data: { transcript: aFirefliesMeeting() } }),
    });

    await expect(api.transcript(GOLDEN_MEETING_ID)).rejects.toMatchObject({ code: "paid_required" });
  });

  it("a dead key is auth_failed", async () => {
    fake.killKey(FAKE_FIREFLIES_API_KEY);

    await expect(api.user()).rejects.toMatchObject({ code: "auth_failed", operation: "user" });
  });

  it("a missing meeting is object_not_found", async () => {
    await expect(api.transcript("missing")).rejects.toMatchObject({ code: "object_not_found", operation: "transcript" });
  });
});

describe("a 2xx this client cannot read is FirefliesResponseUnreadable", () => {
  it.each([
    ["an HTML page", "text/html", "<html>maintenance</html>"],
    ["JSON without data or errors", "application/json", "{}"],
    ["an empty errors list and no data", "application/json", '{"errors":[]}'],
    ["a JSON string", "application/json", '"ok"'],
  ])("%s", async (_what, contentType, body) => {
    fake.answerOnce(() => true, { status: 200, contentType, body });

    await expect(api.user()).rejects.toBeInstanceOf(FirefliesResponseUnreadable);
  });

  it("a meeting answer without the transcript field — only an explicit null means none", async () => {
    fake.answerOnce(() => true, { status: 200, contentType: "application/json", body: '{"data":{}}' });

    await expect(api.transcript(GOLDEN_MEETING_ID)).rejects.toBeInstanceOf(FirefliesResponseUnreadable);
  });

  it("a listing that is not a list, or a user that is not an object", async () => {
    fake.answerOnce(() => true, { status: 200, contentType: "application/json", body: '{"data":{"transcripts":{}}}' });
    await expect(api.transcripts({ toDate: TO_DATE, limit: 50, skip: 0 })).rejects.toBeInstanceOf(FirefliesResponseUnreadable);

    fake.answerOnce(() => true, { status: 200, contentType: "application/json", body: '{"data":{"user":null}}' });
    await expect(api.user()).rejects.toBeInstanceOf(FirefliesResponseUnreadable);
  });
});
