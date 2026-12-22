import { z } from "zod";
import { isUuid } from "../uuid.js";

/**
 * **Device scope is the Source list, full stop**.
 *
 *  The actions half is
 * **removed, not deferred**: a Device that may read the Manifest but not the files cannot sync, so
 * the split does nothing useful, and no product need for it is named anywhere. There is no `actions`
 * field here, no `Permission` type, and adding one back is an ADR, not a refactor.
 *
 * A scope is therefore `"all"` **or** an explicit list of Connection ids — and
 * **empty, unknown or mixed all deny**. That fail-closed rule is the one thing the prototype got
 * right (`app.js:819-855`) and it is kept verbatim:
 *
 * | Stored value | Verdict | Why |
 * |---|---|---|
 * | `"all"` | allow | the wildcard, spelled exactly |
 * | `["<uuid>", …]` | allow | an explicit subset |
 * | `[]` | **deny** | "no Sources" is not "every Source" |
 * | `["gmail"]` | **deny** | an id we cannot resolve is not a permission |
 * | `["all", "<uuid>"]` | **deny** | mixed: neither reading of it is safe to guess |
 *
 * The schema below is the **only** definition of those rules, used in both directions: the dashboard
 * validates a mint request against it, and the Device guard re-parses the stored row through it on
 * every request. A row that was written before a rule tightened — or edited by hand — therefore
 * denies rather than being trusted because it is already in the database.
 *
 * **What this cannot check yet.** There is no `connections` table until L4, so an id that is a
 * well-formed uuid but belongs to no Connection reads as "explicit subset" here and produces an
 * empty result set at query time — deny by construction rather than by rejection. When Connections
 * exist, membership belongs in the same place this parse does, not in each repository.
 */

/** What the guard resolves from a Device token, beside the vault id. */
export type ConnectionScope = "all" | string[];

/** The wildcard, as a value rather than as a string literal repeated in six files. */
export const ALL_CONNECTIONS = "all";

export const connectionScopeSchema = z.union([
  z.literal(ALL_CONNECTIONS),
  z
    .array(z.string().refine(isUuid, "must be a Connection id"))
    .min(1, "an empty Source list grants nothing — say \"all\" or name the Connections"),
]);

/**
 * Reads a stored `sources` value. **Fail closed**: anything that is not one of the
 * two allowed shapes is `undefined`, and every caller turns `undefined` into a denial. There is no
 * overload that returns a default, because the default would be the wildcard.
 */
export function parseConnectionScope(value: unknown): ConnectionScope | undefined {
  const parsed = connectionScopeSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
