import { z } from "zod";
import { connectFailureReasonSchema, connectionRefusalReasonSchema } from "./connections.js";

/**
 * **The product-analytics event catalogue, and the whole of what may leave for PostHog**.
 *
 * Every event the api sends is named here with every property it may carry, as `z.strictObject`: a
 * property not written below is a refusal, not a pass-through. `AnalyticsService` parses each event
 * against its schema and drops what does not parse, so a field cannot reach PostHog by being added
 * at a call site. Nothing a Source holds — names, paths, titles, and no counts or sizes — and nobody's
 * email or name is ever a property; the person is the event's `distinct_id`, the Account id.
 */

/** A Source type slug as the catalog spells it (`gmail`, `google_drive`, `fixture-files`). */
const sourceTypeSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);

/** The funnel's nine failure reasons. */
export const connectFunnelFailureReasonSchema = z.enum([
  "user_denied",
  "link_invalid",
  "credential_rejected",
  "insufficient_permissions",
  "account_conflict",
  "unreachable",
  "provider_error",
  "abandoned",
  "invalid_request",
]);

/** The contract code a `reason` was mapped from, or `none` where there is none. Never provider text. */
export const connectFunnelFailureDetailSchema = z.union([
  connectFailureReasonSchema,
  connectionRefusalReasonSchema,
  z.literal("none"),
]);

const sourceProperties = { source_type: sourceTypeSchema, experimental: z.boolean() };

/**
 * A first connect, or a person's repair of a Connection that exists  — `oauth_states.purpose`'s own two words. Automatic transitions send nothing.
 */
export const connectPurposeSchema = z.enum(["connect", "reauthorize"]);

const connectProperties = { ...sourceProperties, purpose: connectPurposeSchema };

/**
 * **Every word a failed read can be filed under** — the api's own vocabulary, kept here so the
 * catalogue and `connections.last_read_outcome` are typed from one list. The first nine are the classifiers' `SourceOutcome` kinds, kept equal by
 * `apps/api/test/read-failure-kinds.test.ts`; `internal` is a plugin or exporter of ours that threw
 * or refused, `renewal` the token refresh that failed before the provider was asked anything.
 *
 * ⚠ Values are never renamed: this word lands in `connections.last_read_outcome`, a metric label and
 * a PostHog property, and a renamed value silently splits every graph that reads it.
 */
export const READ_FAILURE_KINDS = [
  "retry",
  "throttled",
  "credentialStale",
  "needsReconnect",
  "cursorInvalid",
  "itemGone",
  "forbidden",
  "unretrievable",
  "fatal",
  "internal",
  "renewal",
] as const;

/** `process.platform` as a Device reports it, folded: anything but the three we ship for is `other`. */
export const analyticsPlatformSchema = z.enum(["darwin", "linux", "win32", "other"]);
export type AnalyticsPlatform = z.infer<typeof analyticsPlatformSchema>;

/** A client's version, when what it reported is one — `1.4.2`, `0.9.0-beta.1`. Never free text. */
export const analyticsAppVersionSchema = z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,40})?$/);

/** The door a person signed in through. */
const signInMethodSchema = z.enum(["google", "email"]);

/** The server catalogue. The pure construction lets browser-only schemas omit this vocabulary. */
export const ANALYTICS_EVENTS = /* @__PURE__ */ (() => ({
  /** The person followed a Source in the catalog to its screen. */
  source_clicked: z.strictObject(sourceProperties),
  /** The api received a connect request for a Source: a first connect, or a repair. */
  connect_started: z.strictObject(connectProperties),
  /** A connect was refused, or a first connect abandoned. */
  connect_failed: z.strictObject({
    ...connectProperties,
    reason: connectFunnelFailureReasonSchema,
    detail: connectFunnelFailureDetailSchema,
  }),
  /** A Connection reached `active` for the first time, or a repair landed. */
  connect_succeeded: z.strictObject(connectProperties),
  /** A sign-in created the Account, and its session was issued. */
  account_created: z.strictObject({ method: signInMethodSchema }),
  /** A sign-in issued a session — not a step-up of a session in hand, not a refusal. */
  signed_in: z.strictObject({ method: signInMethodSchema, is_new: z.boolean() }),
  /** A Connection's first read landed — once per Connection. */
  source_first_read_finished: z.strictObject(sourceProperties),
  /**
   * A read failed for a reason other than the last one — a Connection failing the same way every tick
   * sends it once. The kind, never the provider's text.
   */
  source_read_failed: z.strictObject({
    ...sourceProperties,
    failure_kind: z.enum(READ_FAILURE_KINDS),
    /** No read of this Connection has landed yet. */
    is_first: z.boolean(),
  }),
  /** A Connection moved to `needs_reconnect`. Why stays in the log. */
  source_needs_reconnect: z.strictObject(sourceProperties),
  /** A person disconnected a Connection. */
  source_disconnected: z.strictObject(sourceProperties),
  /**
   * The Vault's Manifest reached version 1 — the server has its first answer for a Device, once per
   * Vault. Version 1 is also the authoritative-empty marker, so a Vault whose first
   * Source was empty counts too: the step is "a Device would get an answer", not "there are files".
   */
  vault_first_data_ready: z.strictObject({}),
  /** A person minted a Setup code: for every Source or chosen ones, and whether any is filtered. */
  setup_code_created: z.strictObject({ scope: z.enum(["all", "chosen"]), has_filters: z.boolean() }),
  /** Somebody, signed in or not, was sent to a client's installer. Anonymous: no session is read. */
  client_download_redirected: z.strictObject({ client: z.enum(["desktop_mac", "desktop_windows"]) }),
  /**
   * A Setup code was redeemed: a Device exists. Desktop or CLI is not said — the only place that
   * lives is the name the client reports, which embeds a hostname and is never read.
   */
  device_enrolled: z.strictObject({ platform: analyticsPlatformSchema, app_version: analyticsAppVersionSchema.optional() }),
  /** A Device's first authenticated request — once per Device. */
  device_first_seen: z.strictObject({ platform: analyticsPlatformSchema }),
  /** A Device first reported files on its disk — that there are files, never how many. */
  device_files_delivered: z.strictObject({}),
  /**
   * A person asked for a Source the catalog lacks: the list's slug
   * when the text names an entry (`known`), the folded typed text otherwise, and the optional note.
   */
  source_requested: z.strictObject({
    requested: z.string().min(1).max(100),
    known: z.boolean(),
    note: z.string().max(500).optional(),
  }),
} as const))();

export type AnalyticsEventName = keyof typeof ANALYTICS_EVENTS;
export type AnalyticsEventProperties<E extends AnalyticsEventName> = z.input<(typeof ANALYTICS_EVENTS)[E]>;

/**
 * **The events the browser may name**. Closed: the browser
 * reports what a person did, and every other event is the server's own to send.
 */
export const clientAnalyticsEventSchema = z.enum(["source_clicked"]);

/**
 * The body of `POST /api/dashboard/analytics/events`. No Account in it — the server sends as the
 * session's, and a `source_type` the catalog does not have is a `400`.
 */
export const recordAnalyticsEventRequestSchema = z.object({
  event: clientAnalyticsEventSchema,
  source_type: z.string().min(1).max(64),
});

export type RecordAnalyticsEventRequestWire = z.infer<typeof recordAnalyticsEventRequestSchema>;

/** `204`, no body. `z.undefined()` so a server that starts answering with one fails at the edge. */
export const recordAnalyticsEventResponseSchema = z.undefined();

/**
 * The body of `POST /api/dashboard/analytics/source-requests`:
 * what the person typed, as typed — the server normalises it.
 */
export const requestSourceRequestSchema = z.object({
  requested: z.string().trim().min(1).max(100),
  note: z.string().trim().max(500).optional(),
});

export type RequestSourceRequestWire = z.infer<typeof requestSourceRequestSchema>;
