import type { DashboardConnectionState } from "@moat8/contract";
import { isWarm } from "../vault/warmth.js";

/**
 * Ranked here and nowhere else.**.
 *
 * A pure function over the facts, with no database, no HTTP and no clock of its own. The
 * shape it returns is the discriminated union `@moat8/contract`'s `dashboardVaultLineSchema`
 * describes — in camelCase, because the wire's `snake_case` is produced once at the edge by
 * `CamelCaseToSnakeCaseInterceptor`.
 *
 * ## The ranking is two judgements, and they are the reason this is not four booleans
 *
 * First match wins, and the order is `needs_reconnect` → cold → a failed read → the quiet line:
 *
 * 1. **`needs_reconnect` outranks everything** because it is true regardless of who is collecting,
 *    and it is the one thing the person can fix from where they are standing. It is also the only
 *    variant with an action and the only one coloured as a problem.
 * 2. **Cold outranks a failed read**, deliberately. With no Device running, a stale read
 *    is evidence of nothing, and reporting it would manufacture worry out of a switched-off laptop.
 *    The demand signal is the permission. so the sentence is
 *    neutral and carries no numbers, because with nothing running a count of anything is not
 *    evidence.
 * 3. **A failed read** is the honest middle: we asked, we could not, we keep trying.
 * 4. Otherwise the quiet line, with no freshness clause: the cards below carry each Connection's
 *    own `last_read_at`.
 *
 * Sending the SPA four flags and letting it decide was rejected in the contract and again here: two
 * clients re-deriving a precedence is two clients that disagree about it the first time somebody
 * adds a variant, and the card and the line would then say different things about one moment.
 *
 * ## What it may not read, ever
 *
 * Why a refresh job failed  — not filtered, not truncated, not
 * classified: **not read**. It holds an id plus a provider's own words and is an operator's log line.
 * It is absent from this function's inputs rather than ignored inside it, so there is no value here
 * a later edit could reach for.
 */

/** One Connection, reduced to the facts the line is a function of. */
export interface RankedConnection {
  /** A card's state: `connecting` and `disconnected` have none. */
  readonly state: DashboardConnectionState;
  /** The plugin's catalog key — used only to decide whether the type below is ambiguous. */
  readonly sourceType: string;
  /**
   * **The type the sentence interpolates when exactly one Connection needs reconnecting**
   *  — the card's own `source_name`, from the registry. Not the
   * account: naming the account without also naming the type would be a fresh unlabelled fact,
   * and the type is the one word every card and this line can share.
   */
  readonly sourceName: string;
  readonly lastReadAt: Date | null;
  readonly lastReadFailedAt: Date | null;
}

export type VaultLine =
  | {
      readonly kind: "needs_reconnect";
      readonly connectionCount: number;
      readonly needsReconnectCount: number;
      readonly sourceName: string | null;
    }
  | { readonly kind: "cold" }
  | { readonly kind: "read_failed"; readonly connectionCount: number; readonly readFailedCount: number }
  | { readonly kind: "all_connected"; readonly connectionCount: number };

export interface VaultLineFacts {
  /**
   * The Connections that have a card — `disconnected` ones are already gone, because
   * "1 of 5" must count what the person can see or the sentence is arithmetic about nothing.
   */
  readonly connections: readonly RankedConnection[];
  /** `vaults.last_pulse_at`. `null` for a Vault no Device has ever pulsed, which is cold. */
  readonly lastPulseAt: Date | null;
  readonly pulseIntervalSeconds: number;
  /** Passed in, never read from the clock, so warmth expiring is an argument in every test. */
  readonly now: Date;
}

/**
 * `failed > read` is *we tried and could
 * not*, `read` alone is *when*, neither is *never*.
 *
 * Exported because the aggregate line and the card must agree about it by construction. Evaluating
 * the same comparison twice, once here and once in the browser, is precisely how the line comes to
 * say "we could not read 1 of 5" over five quiet cards.
 */
export function hasFailedRead(connection: RankedConnection): boolean {
  const { lastReadAt, lastReadFailedAt } = connection;
  if (lastReadFailedAt === null) return false;
  return lastReadAt === null || lastReadFailedAt.getTime() > lastReadAt.getTime();
}

export function rankVaultLine(facts: VaultLineFacts): VaultLine {
  const { connections } = facts;
  const connectionCount = connections.length;

  const needsReconnect = connections.filter((connection) => connection.state === "needs_reconnect");
  if (needsReconnect.length > 0) {
    // Named only when there is exactly one **and** its type is unambiguous. The name is the *type* — the card's `source_name` — because that is the one word
    // every card shares; naming an account instead would be a fact the sentence never introduced.
    // Where a second Connection of that same type exists, anywhere in the Vault and not only among
    // the ones needing reconnecting, a bare type does not say *which* one — "1 of 5 needs
    // reconnecting — Notion" is not honest with two Notion cards on screen — and the existing
    // no-name variant is what stays true.
    const lone = needsReconnect.length === 1 ? needsReconnect[0] : undefined;
    const ambiguous =
      lone !== undefined && connections.filter((connection) => connection.sourceType === lone.sourceType).length > 1;
    return {
      kind: "needs_reconnect",
      connectionCount,
      needsReconnectCount: needsReconnect.length,
      sourceName: lone !== undefined && !ambiguous ? lone.sourceName : null,
    };
  }

  if (!isWarm(facts.lastPulseAt, facts.now, facts.pulseIntervalSeconds)) {
    return { kind: "cold" };
  }

  const readFailedCount = connections.filter(hasFailedRead).length;
  if (readFailedCount > 0) {
    return { kind: "read_failed", connectionCount, readFailedCount };
  }

  // Also the answer for a Vault with no Connections at all while a Device *is* running: nothing
  // needs reconnecting, nothing failed, and the honest count is zero. And this branch is what it becomes the moment a Device starts pulsing into an empty Vault.
  return { kind: "all_connected", connectionCount };
}
