import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **Cal.com, from its docs, with invented content** [cal.com/docs/api-reference/v2: `me`,
 * `event-types/get-all-event-types`, `schedules/get-all-schedules`, `bookings/get-all-bookings`].
 *
 * ⚠ What the docs could not tell us:
 * - **The HTTP status of a refused key.** The fork's own `raise_for_status` reads a plain status
 *   line; `401` is the fixture's assumption.
 * - **The exact shape of `GET /v2/me`.** Not called by the fork at all — it is this Source's own
 *   identity call — so its `{status, data}` envelope is inferred from every other v2 endpoint the
 *   fork reads, which all wrap their payload the same way.
 * - **Whether any listing pages past one call**, with `pagination.hasNextPage`; one event type, one
 *   schedule and one booking fit the fork's single page of each here.
 */

const ME = { status: "success", data: { id: 4001, username: "ada", email: "ada@acme.example" } };

const EVENT_TYPE_ID = 501;
const SCHEDULE_ID = 601;
const BOOKING_UID = "bk-genesis";

const EVENT_TYPE = {
  id: EVENT_TYPE_ID,
  title: "30 Minute Meeting",
  slug: "30min",
  description: "A short call to get acquainted.",
  lengthInMinutes: 30,
  bookingUrl: "https://cal.com/ada/30min",
  hidden: false,
};
const SCHEDULE = {
  id: SCHEDULE_ID,
  ownerId: ME.data.id,
  name: "Working hours",
  timeZone: "Europe/London",
  availability: [{ days: ["Monday", "Tuesday"], startTime: "09:00", endTime: "17:00" }],
  isDefault: true,
};
const BOOKING = {
  uid: BOOKING_UID,
  id: 701,
  title: "Ada Lovelace renewal call",
  description: "Discuss the renewal ahead of the quarter end.",
  status: "accepted",
  start: "2025-09-15T10:00:00.000Z",
  end: "2025-09-15T10:30:00.000Z",
  duration: 30,
  createdAt: "2025-09-01T00:00:00.000Z",
  updatedAt: "2025-09-01T00:00:00.000Z",
  location: "https://meet.google.com/abc-defg-hij",
  eventTypeId: EVENT_TYPE_ID,
};

function over(includeBooking: boolean): RouteMap {
  return {
    "GET /v2/event-types": () => ({ body: JSON.stringify({ status: "success", data: [EVENT_TYPE] }) }),
    "GET /v2/schedules": () => ({ body: JSON.stringify({ status: "success", data: [SCHEDULE] }) }),
    "GET /v2/bookings": () => ({ body: JSON.stringify({ status: "success", data: includeBooking ? [BOOKING] : [], pagination: { returnedItems: includeBooking ? 1 : 0 } }) }),
  };
}

const FILES = [
  { path: "calcom/Cal.com 1__4001/calbooking/Ada Lovelace renewal call__bk-genesis.md", body: "Discuss the renewal ahead of the quarter end." },
  { path: "calcom/Cal.com 1__4001/caleventtype/30 Minute Meeting__501.md", body: "A short call to get acquainted." },
  // `time_zone` is not embeddable on `CalScheduleEntity` — only `availability` and `overrides` are —
  // so the schedule's body phrase comes from the availability block instead.
  { path: "calcom/Cal.com 1__4001/calschedule/Working hours__601.md", body: "Monday" },
];

export const CALCOM_FIXTURE: ExperimentalFixture = {
  routes: { "GET /v2/me": () => ({ body: JSON.stringify(ME) }), ...over(true) },
  unauthorized: { status: 401, body: JSON.stringify({ status: "error", error: { message: "Invalid API key" } }) },
  // The fork's `CalSource._get` retries with a bare `@retry(stop_after_attempt(3))` — no predicate, so
  // a 401 is sent three times (1 s + 2 s apart) before the read ends. Bounded; a fork fix narrowing it
  // to rate limits and timeouts, like every other Source here, is open.
  refusedRequests: 3,
  account: { account: "4001", credentialOwner: null, accountName: "ada" },
  files: FILES,
  // The booking, cancelled at the provider and dropped from the listing.
  oneRemoved: { routes: { "GET /v2/me": () => ({ body: JSON.stringify(ME) }), ...over(false) }, path: FILES[0]!.path },
};
