import { z } from "zod";

/**
 * **Field shapes shared by the Dashboard API's schemas — strict, where `primitives.ts` is
 * tolerant.**
 *
 * The difference between the two files is the difference between the two surfaces, and it is worth
 * one paragraph because the tolerant ones are right next door and copying them here would be the
 * easy mistake:
 *
 * - [`primitives.ts`](./primitives.js) describes the **prototype** server as seen by a shipped
 *   client that upgrades on its own schedule. Unknown keys pass, absent fields become
 *   `null`, loose values coerce. Here an unexpected shape means the two
 *   halves genuinely disagree, and the parse failing is how that is found — in CI, not by a screen
 *   quietly rendering `null`.
 *
 * ## Everything here describes the wire, in `snake_case`
 *
 *  Field names *and* enum values are `snake_case` on the wire. `apps/api` gets there
 * with one mechanism and these schemas must not invent a second one:
 * `CamelCaseToSnakeCaseInterceptor` maps **keys** on the way out and `SnakeCaseToCamelCasePipe` maps
 * them on the way in, both registered once globally, so a handler returns its ordinary camelCase
 * object and the edge does the rest. Values are never touched — which is why every enum member
 * below and in the dashboard schemas is *authored* in `snake_case` (`needs_reconnect`, not
 * `needsReconnect`): the interceptor cannot save an enum, and a value it could rewrite would be a
 * second mechanism.
 *
 * Two consequences a route agent should have in hand:
 *
 * - **A handler must not be typed as returning one of these schemas.** It returns the camelCase
 *   shape; the interceptor produces the `snake_case` these describe. The place to assert the two
 *   agree is a test that parses a real HTTP response body with the schema.
 * - **Every field name here round-trips the case edge losslessly** (no digits, no acronyms,
 *   no leading underscore) — `apps/api/test/wire-case.test.ts` asserts exactly that against these
 *   payloads, because a name that did not round-trip would be discovered as a missing field on a
 *   screen rather than as a red test.
 */

/**
 * An instant, ISO-8601 with an offset — what `Date#toISOString()` produces and what every
 * timestamp on this surface is. Strict on purpose: `apps/web` renders these as relative times, and a string that is not a date renders as "Invalid Date" rather than failing.
 */
export const isoTimestamp = z.iso.datetime();

/** An instant that has honestly not happened yet — never absent, never `""`, `null` instead. */
export const nullableIsoTimestamp = isoTimestamp.nullable();

/**
 * A **calendar day**, `yyyy-mm-dd`, and never an instant.
 *
 * The one field shaped like this is how far back a Source's archive reaches, which is a whole UTC day
 * by construction. It is not an `isoTimestamp` with the time zeroed: an instant invites the client to
 * render it in the reader's own zone, and a floor rendered a day early for half the world is exactly
 * the kind of quiet wrongness the field exists to remove.
 */
export const isoDate = z.iso.date();

/** A count of things. Non-negative and whole, so a screen can print it without checking. */
export const wireCount = z.int().nonnegative();
