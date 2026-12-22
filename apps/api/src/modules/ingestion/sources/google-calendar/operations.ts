import { z } from "zod";
import { ApiError } from "../../../../platform/http/api-error.js";
import { defineSourceOperation, type SourceOperationContext, type SourceWriteOperationContext } from "../../source-operation.js";
import { HttpResponseError, type HttpRequest } from "../../transport.js";
import type { CalendarEndpoints } from "./calendar-api.js";

// google-direct-2026-11-03, Calendar v3 events resource; additive read fields stay native JSON.
const native = <T extends z.ZodRawShape>(shape: T) => z.object(shape).catchall(z.json());
const stringMapValues = z.array(z.string());
// Record parsers skip __proto__; validate raw values in parallel without erasing the pinned map schema.
const stringMap = z.intersection(z.record(z.string(), z.string()), z.unknown().refine(value => value !== null && typeof value === "object" && !Array.isArray(value) && stringMapValues.safeParse(Object.values(value)).success));
const bytes = (max: number) => z.string().max(max).refine(value => Buffer.byteLength(value, "utf8") <= max);
const id = bytes(2048).min(1).refine(value => value !== "." && value !== "..", "Expected a provider ID");
const token = bytes(16 * 1024).min(1);
const rfc3339 = (local: boolean) => z.string().regex(local
  ? /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?$/
  : /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/)
  .refine(value => z.iso.datetime({offset: true, local}).safeParse(value.toUpperCase()).success);
const timestamp = rfc3339(false);
const person = native({id: z.string().optional(), email: z.string().optional(), displayName: z.string().optional(), self: z.boolean().optional()});
const when = native({date: z.iso.date().optional(), dateTime: rfc3339(true).optional(), timeZone: z.string().optional()})
  .refine(value => (value.date !== undefined) !== (value.dateTime !== undefined), "Expected date or dateTime")
  .refine(value => value.dateTime === undefined || value.timeZone !== undefined || timestamp.safeParse(value.dateTime).success, "Local dateTime requires timeZone");
const reminder = native({method: z.string(), minutes: z.number().int()});
const eventSchema = native({
  id, kind: z.literal("calendar#event").optional(), etag: z.string().optional(), status: z.enum(["confirmed", "tentative", "cancelled"]).optional(),
  htmlLink: z.string().optional(), created: timestamp.optional(), updated: timestamp.optional(), summary: z.string().optional(),
  description: z.string().optional(), location: z.string().optional(), colorId: z.string().optional(),
  creator: person.optional(), organizer: person.optional(), start: when.optional(), end: when.optional(),
  endTimeUnspecified: z.boolean().optional(), recurrence: z.array(z.string()).optional(), recurringEventId: id.optional(), originalStartTime: when.optional(),
  transparency: z.string().optional(), visibility: z.string().optional(), iCalUID: z.string().optional(), sequence: z.number().int().optional(),
  attendees: z.array(native({
    ...person.shape, organizer: z.boolean().optional(), resource: z.boolean().optional(), optional: z.boolean().optional(),
    responseStatus: z.enum(["needsAction", "declined", "tentative", "accepted"]).optional(), comment: z.string().optional(), additionalGuests: z.number().int().optional(),
  })).optional(), attendeesOmitted: z.boolean().optional(),
  extendedProperties: native({private: stringMap.optional(), shared: stringMap.optional()}).optional(),
  hangoutLink: z.string().optional(), conferenceData: native({
    createRequest: native({requestId: z.string().optional(), conferenceSolutionKey: native({type: z.string().optional()}).optional(), status: native({statusCode: z.string().optional()}).optional()}).optional(),
    entryPoints: z.array(native({entryPointType: z.string().optional(), uri: z.string().optional(), label: z.string().optional(), pin: z.string().optional(), accessCode: z.string().optional(), meetingCode: z.string().optional(), passcode: z.string().optional(), password: z.string().optional()})).optional(),
    conferenceSolution: native({key: native({type: z.string().optional()}).optional(), name: z.string().optional(), iconUri: z.string().optional()}).optional(),
    conferenceId: z.string().optional(), signature: z.string().optional(), notes: z.string().optional(),
  }).optional(),
  anyoneCanAddSelf: z.boolean().optional(), guestsCanInviteOthers: z.boolean().optional(), guestsCanModify: z.boolean().optional(), guestsCanSeeOtherGuests: z.boolean().optional(),
  privateCopy: z.boolean().optional(), locked: z.boolean().optional(),
  reminders: native({useDefault: z.boolean().optional(), overrides: z.array(reminder).optional()}).optional(),
  source: native({url: z.string().optional(), title: z.string().optional()}).optional(),
  gadget: native({type: z.string().optional(), title: z.string().optional(), link: z.string().optional(), iconLink: z.string().optional(), width: z.number().int().optional(), height: z.number().int().optional(), display: z.string().optional(), preferences: stringMap.optional()}).optional(),
  workingLocationProperties: native({
    type: z.string().optional(), homeOffice: z.json().optional(), customLocation: native({label: z.string().optional()}).optional(),
    officeLocation: native({buildingId: z.string().optional(), floorId: z.string().optional(), floorSectionId: z.string().optional(), deskId: z.string().optional(), label: z.string().optional()}).optional(),
  }).optional(),
  outOfOfficeProperties: native({autoDeclineMode: z.string().optional(), declineMessage: z.string().optional()}).optional(),
  focusTimeProperties: native({autoDeclineMode: z.string().optional(), declineMessage: z.string().optional(), chatStatus: z.string().optional()}).optional(),
  birthdayProperties: native({contact: z.string().optional(), type: z.string().optional(), customTypeName: z.string().optional()}).optional(),
  attachments: z.array(native({fileUrl: z.string().optional(), title: z.string().optional(), mimeType: z.string().optional(), iconLink: z.string().optional(), fileId: z.string().optional()})).optional(),
  eventType: z.string().optional(),
});
const pageSchema = native({
  kind: z.literal("calendar#events"), etag: z.string().optional(), summary: z.string().optional(), description: z.string().optional(),
  updated: timestamp.optional(), timeZone: z.string().optional(), accessRole: z.string().optional(), defaultReminders: z.array(reminder).optional(),
  items: z.array(eventSchema).max(100).optional(), nextPageToken: token.optional(), nextSyncToken: token.optional(),
});
const representation = {timeZone: bytes(8192).optional(), maxAttendees: z.number().int().min(1).max(100).optional()};
const paging = {maxResults: z.number().int().min(1).max(100).optional().describe("Defaults to 100; one native page only"), pageToken: token.optional(), timeMin: timestamp.optional(), timeMax: timestamp.optional(), showDeleted: z.boolean().optional(), ...representation};
const listQuery = z.strictObject({
  ...paging, updatedMin: timestamp.optional(), q: bytes(8192).optional(), iCalUID: bytes(8192).optional(),
  orderBy: z.enum(["startTime", "updated"]).optional(), singleEvents: z.boolean().optional(),
  privateExtendedProperty: z.array(bytes(8192)).max(100).optional(), sharedExtendedProperty: z.array(bytes(8192)).max(100).optional(), syncToken: token.optional(),
}).refine(query => query.timeMin === undefined || query.timeMax === undefined || Date.parse(query.timeMax) > Date.parse(query.timeMin), "timeMax must be after timeMin")
  .refine(query => query.orderBy !== "startTime" || query.singleEvents === true, "startTime requires singleEvents")
  .refine(query => query.syncToken === undefined || (query.showDeleted !== false && [query.iCalUID, query.orderBy, query.privateExtendedProperty, query.q, query.sharedExtendedProperty, query.timeMin, query.timeMax, query.updatedMin].every(value => value === undefined)), "Incompatible syncToken query")
  .describe("timeMax must be after timeMin. orderBy=startTime requires singleEvents=true. syncToken excludes iCalUID, orderBy, privateExtendedProperty, q, sharedExtendedProperty, timeMin, timeMax, updatedMin and showDeleted=false. Timestamps and tokens are never rewritten.");
const instancesQuery = z.strictObject({...paging, originalStart: bytes(8192).optional()})
  .refine(query => query.timeMin === undefined || query.timeMax === undefined || Date.parse(query.timeMax) > Date.parse(query.timeMin), "timeMax must be after timeMin");
const requirements = {any_of: ["calendar.readonly", "calendar.events", "calendar.events.readonly"].map(scope => ({all: [{kind: "oauth_scope" as const, value: `https://www.googleapis.com/auth/${scope}`}]}))};


// Writable subset pinned to google-direct-2026-11-03 / Calendar v3 Event; no output-only or async fields.
const responseStatus = z.enum(["accepted", "declined", "tentative", "needsAction"]);
const recurrenceLine = z.string().regex(/^(?:[Rr][Rr][Uu][Ll][Ee]|[Ee][Xx][Rr][Uu][Ll][Ee]|[Rr][Dd][Aa][Tt][Ee]|[Ee][Xx][Dd][Aa][Tt][Ee])(?:;[^:\r\n]+)?:[^\r\n]+$/).describe("RFC5545 RRULE, EXRULE, RDATE or EXDATE; DTSTART/DTEND belong in start/end");
const eventFields = {
  summary: z.string().optional(), description: z.string().optional(), location: z.string().optional(), colorId: z.string().optional(),
  start: when.strict().optional(), end: when.strict().optional(), endTimeUnspecified: z.boolean().optional(), recurrence: z.array(recurrenceLine).optional(),
  attendees: z.array(z.strictObject({email: z.email(), displayName: z.string().optional(), resource: z.boolean().optional(), optional: z.boolean().optional(), responseStatus: responseStatus.optional(), comment: z.string().optional(), additionalGuests: z.int().nonnegative().optional()})).optional(),
  attendeesOmitted: z.boolean().optional(),
  reminders: z.strictObject({useDefault: z.boolean().optional(), overrides: z.array(z.strictObject({method: z.enum(["email", "popup"]), minutes: z.int().min(0).max(40320)})).max(5).optional()}).optional(),
  transparency: z.enum(["opaque", "transparent"]).optional(), visibility: z.enum(["default", "public", "private", "confidential"]).optional(),
  extendedProperties: z.strictObject({private: stringMap.optional(), shared: stringMap.optional()}).optional(),
  guestsCanInviteOthers: z.boolean().optional(), guestsCanModify: z.boolean().optional(), guestsCanSeeOtherGuests: z.boolean().optional(), anyoneCanAddSelf: z.boolean().optional(),
  attachments: z.array(z.strictObject({fileUrl: z.url(), title: z.string().optional(), mimeType: z.string().optional(), iconLink: z.url().optional()})).max(25).optional(),
  source: z.strictObject({url: z.url().regex(/^[Hh][Tt][Tt][Pp][Ss]?:\/\//).optional(), title: z.string().optional()}).optional(),
};
const ifMatch = bytes(2048).min(1).regex(/^[\x20-\x7e\x80-\xff]+$/).describe("Exact If-Match header; omission is an unconditional edit");
const freshEtag = ifMatch.refine(value => /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/.test(value), "Expected a single provider entity tag");
const writeQuery = {sendUpdates: z.enum(["all", "externalOnly", "none"]).describe("Required explicit notification choice; none can impair propagation in Google")};
const saveQuery = z.strictObject({...writeQuery, supportsAttachments: z.boolean().optional()});
const writeRequirements = {any_of: [{all: [{kind: "oauth_scope" as const, value: "https://www.googleapis.com/auth/calendar.events"}]}]};

const permissionUpgrade = {
  family: "calendar-events", description: "Create, edit, delete events and answer invitations", flow: "oauth" as const,
  instructions: "Allow applications to change events this Google account can edit and answer invitations only as its verified primary identity. Each command explicitly chooses who is notified; saving does not prove invitation delivery. Sync selection does not restrict direct operations, and the Vault updates through normal sync. After an unknown outcome, reconcile Calendar before a new command.",
  profiles: [{id: "events", description: "Allow event changes (calendar.events); keep existing reading permissions", requested_scopes: ["https://www.googleapis.com/auth/calendar.events"], requirements: writeRequirements}],
};

function eventUrl(base: string, calendarId: string, eventId: string | undefined, query: Record<string, string | boolean | undefined>) {
  const url = new URL(`${base}/calendars/${encodeURIComponent(calendarId)}/events${eventId === undefined ? "" : `/${encodeURIComponent(eventId)}`}`);
  for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
  return url.href;
}
async function saveEvent(context: SourceWriteOperationContext, request: HttpRequest) {
  const evidence = (response: {status: number}) => response.status === 200 ? "succeeded" as const : response.status === 412 && request.method === "PATCH" ? "conflict" as const : undefined;
  try {
    const response = await context.mutate(request, evidence);
    return response.status === 200 ? {outcome: "succeeded" as const, result: response.json<z.input<typeof eventSchema>>()} : {outcome: "unknown" as const};
  } catch (error) {
    if (error instanceof HttpResponseError && evidence(error.response) === "conflict") return {outcome: "conflict" as const};
    if (error instanceof HttpResponseError) {
      const refusal = z.object({error: z.object({code: z.int(), errors: z.array(z.object({reason: z.string()}).catchall(z.json())).min(1)}).catchall(z.json())}).catchall(z.json()).safeParse(error.response.json());
      if (refusal.success && refusal.data.error.code === error.response.status) {
        const reasons = refusal.data.error.errors.map(item => item.reason);
        if (error.response.status === 409 && request.method === "POST" && reasons.every(reason => reason === "duplicate")) return {outcome: "conflict" as const};
        if (error.response.status === 400 && reasons.every(reason => reason === "badRequest" || reason === "required" || reason === "invalid")) return {outcome: "rejected" as const};
      }
    }
    throw error;
  }
}

async function read<T>(context: SourceOperationContext, base: string, calendarId: string, suffix: string, query: Record<string, string | number | boolean | string[] | undefined>): Promise<T> {
  const url = new URL(`${base}/calendars/${encodeURIComponent(calendarId)}/events${suffix}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) for (const entry of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(entry));
  }
  try {
    return (await context.read({method: "GET", url: url.href})).json<T>();
  } catch (error) {
    if (error instanceof HttpResponseError && error.response.status === 410 && query.syncToken !== undefined) {
      throw new ApiError(409, "provider_sync_token_expired", "Calendar sync token expired; restart the caller's synchronization");
    }
    throw error;
  }
}

export function calendarOperations(endpoints: CalendarEndpoints) {
  return {
    "events.insert": defineSourceOperation({
      description: "Create an event with explicit sendUpdates. Caller event IDs use base32hex, not general exactly-once delivery. Success confirms saving, not invitation delivery or immediate Vault update. Reconcile unknown before a new key; replay/status never reexecute.",
      effect: "write", inputSchema: z.strictObject({calendar_id: id, body: z.strictObject({...eventFields, start: when.strict(), end: when.strict(), id: z.string().min(5).max(1024).regex(/^[0-9a-v]+$/).optional()}).refine(body => !body.recurrence?.length || [body.start, body.end].every(when => when.dateTime === undefined || !!when.timeZone), "Timed recurring inserts require start/end timeZone").describe("Timed recurring inserts require start.timeZone and end.timeZone; all-day dates retain native semantics"), query: saveQuery}), resultSchema: eventSchema, requirements: writeRequirements, permissionUpgrade,
      execute: (input, context) => saveEvent(context, {method: "POST", url: eventUrl(endpoints.calendarApiBaseUrl, input.calendar_id, undefined, input.query), headers: {"content-type": "application/json"}, body: JSON.stringify(input.body)}),
    }),
    "events.patch": defineSourceOperation({
      description: "Patch explicit event fields; arrays replace the entire array. sendUpdates is required. Exact if_match is optional: absence is an unconditional edit, 412 is conflict without merge/retry. Saving does not prove invitation delivery or immediate Vault update; unknown requires reconciliation.",
      effect: "write", inputSchema: z.strictObject({calendar_id: id, event_id: id, if_match: ifMatch.optional(), body: z.strictObject(eventFields).refine(body => Object.keys(body).length > 0, "Expected a nonempty patch"), query: saveQuery}), resultSchema: eventSchema, requirements: writeRequirements, permissionUpgrade,
      execute: (input, context) => saveEvent(context, {method: "PATCH", url: eventUrl(endpoints.calendarApiBaseUrl, input.calendar_id, input.event_id, input.query), headers: {"content-type": "application/json", ...(input.if_match === undefined ? {} : {"if-match": input.if_match})}, body: JSON.stringify(input.body)}),
    }),
    "events.delete": defineSourceOperation({
      description: "Delete an event with explicit sendUpdates. Optional if_match is passed unchanged; omission is unconditional. Only empty 204 proves deletion; arbitrary 404/410 does not. 412 is conflict without merge/retry. Unknown requires reconciliation, and Vault updates through normal sync.",
      effect: "write", inputSchema: z.strictObject({calendar_id: id, event_id: id, if_match: ifMatch.optional(), query: z.strictObject(writeQuery)}), resultSchema: z.strictObject({deleted: z.literal(true)}), requirements: writeRequirements, permissionUpgrade,
      execute: async (input, context) => {
        try {
          const response = await context.mutate({method: "DELETE", url: eventUrl(endpoints.calendarApiBaseUrl, input.calendar_id, input.event_id, input.query), headers: input.if_match === undefined ? {} : {"if-match": input.if_match}}, evidence => evidence.status === 204 ? "succeeded" : evidence.status === 412 ? "conflict" : undefined);
          return response.status === 204 ? {outcome: "succeeded" as const, result: {deleted: true as const}} : {outcome: "unknown" as const};
        } catch (error) {
          if (error instanceof HttpResponseError && error.response.status === 412) return {outcome: "conflict" as const};
          throw error;
        }
      },
    }),
    "events.rsvp": defineSourceOperation({
      description: "Respond only as the verified primary identity of this Calendar Connection, never for a shared/secondary calendar or caller-selected attendee. A fresh GET must prove one self attendee and matching verified email. Without verified primary email, owner reauthorization is required; no attendee is guessed. PATCH sends only that response using attendeesOmitted and fresh If-Match; caller etag mismatch or 412 is conflict without retry. Saving does not prove invitation delivery or immediate Vault update.",
      effect: "write", inputSchema: z.strictObject({calendar_id: z.literal("primary").optional(), event_id: id, response_status: responseStatus, comment: z.string().optional(), if_match: ifMatch.optional(), query: z.strictObject(writeQuery)}), resultSchema: eventSchema, requirements: writeRequirements, permissionUpgrade,
      execute: async (input, context) => {
        // Calendar's connection probe verifies the primary calendar address; never infer an actor from self alone.
        if (!z.email().safeParse(context.providerAccountId).success) return {outcome: "rejected" as const};
        const response = await context.read({method: "GET", url: eventUrl(endpoints.calendarApiBaseUrl, "primary", input.event_id, {fields: "id,etag,attendees"})});
        if (response.status !== 200) return {outcome: "rejected" as const};
        const parsed = eventSchema.safeParse(response.json());
        if (!parsed.success || parsed.data.id !== input.event_id || !freshEtag.safeParse(parsed.data.etag).success) return {outcome: "rejected" as const};
        const event = parsed.data;
        const self = event.attendees?.filter(attendee => attendee.self === true) ?? [];
        if (self.length !== 1 || !self[0]!.email || self[0]!.email.toLowerCase() !== context.providerAccountId.toLowerCase() || event.attendees!.filter(attendee => attendee.email?.toLowerCase() === context.providerAccountId.toLowerCase()).length !== 1) return {outcome: "rejected" as const};
        if (input.if_match !== undefined && input.if_match !== event.etag) return {outcome: "conflict" as const};
        return saveEvent(context, {method: "PATCH", url: eventUrl(endpoints.calendarApiBaseUrl, "primary", input.event_id, input.query), headers: {"content-type": "application/json", "if-match": event.etag!}, body: JSON.stringify({attendeesOmitted: true, attendees: [{email: self[0]!.email, responseStatus: input.response_status, ...(input.comment === undefined ? {} : {comment: input.comment})}]})});
      },
    }),
    "events.list": defineSourceOperation({
      description: "Read one native Calendar event page (maxResults defaults to 100), including outside sync selection. primary is allowed; provider calendar ACLs still apply. Native page/sync tokens belong to the caller, not Moat8 sync.",
      effect: "read", inputSchema: z.strictObject({calendar_id: id, query: listQuery.optional()}), resultSchema: pageSchema, requirements,
      execute: (input, context) => read(context, endpoints.calendarApiBaseUrl, input.calendar_id, "", {...input.query, maxResults: input.query?.maxResults ?? 100}),
    }),
    "events.get": defineSourceOperation({
      description: "Read a native event by calendar_id and event_id, never by iCalUID or a Vault path. primary is allowed; omitted maxAttendees keeps the provider representation default. Calendar ACLs still apply.",
      effect: "read", inputSchema: z.strictObject({calendar_id: id, event_id: id, query: z.strictObject(representation).optional()}), resultSchema: eventSchema, requirements,
      execute: (input, context) => read(context, endpoints.calendarApiBaseUrl, input.calendar_id, `/${encodeURIComponent(input.event_id)}`, input.query ?? {}),
    }),
    "events.instances": defineSourceOperation({
      description: "Read one native recurring-event occurrences page (maxResults defaults to 100). Use the provider's occurrence event IDs and nextPageToken; no guessed occurrences or automatic pagination. primary is allowed; calendar ACLs still apply.",
      effect: "read", inputSchema: z.strictObject({calendar_id: id, event_id: id, query: instancesQuery.optional()}), resultSchema: pageSchema, requirements,
      execute: (input, context) => read(context, endpoints.calendarApiBaseUrl, input.calendar_id, `/${encodeURIComponent(input.event_id)}/instances`, {...input.query, maxResults: input.query?.maxResults ?? 100}),
    }),
  };
}
