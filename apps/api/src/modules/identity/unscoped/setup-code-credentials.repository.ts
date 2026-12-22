import { asc, eq, inArray, lte } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { setupCodes } from "../setup-codes.table.js";

/**
 * ⚠ **`unscoped/` — see [`accounts.repository.ts`](./accounts.repository.ts) for what this
 * directory means.**
 *
 * `POST /api/device/redeem` is one of exactly two unauthenticated writes in the system, and
 * it is unauthenticated because **the Setup code *is* the credential**. So the lookup below runs
 * before any tenant exists, keyed by the hash of what the caller typed — the same exception the
 * session and Device token lookups have, and the reason all three live under this directory rather
 * than being quietly exempted in place.
 *
 * What the redeemer gets back is the Vault the code belongs to. Everything after that point —
 * creating the Device, spending the code — goes through a `VaultScope` minted from *this* row and
 * from nothing the request said.
 */

/** What one presented Setup code resolves to. Never carries the code, in any form. */
export interface SetupCodeCredential {
  readonly kind: "standard" | "application";
  readonly applicationAuthorizationId: string | null;
  readonly setupCodeId: string;
  readonly vaultId: string;
  /** The name the person gave at mint; `null` for a code minted before names existed. */
  readonly deviceName: string | null;
  /** Raw as stored: parsed fail-closed by the redeem service, never trusted by shape. */
  readonly sources: unknown;
  /** Raw as stored, parsed fail-closed like `sources`. */
  readonly fileFilters: unknown;
  readonly expiresAt: Date;
  /** `null` while the code is unspent. Single use is enforced by the `update`, not by this read. */
  readonly redeemedAt: Date | null;
  /**
   * `null` while the code is still offerable. Read for the same reason
   * `redeemedAt` is — so the service can refuse it in the same breath and with the same words —
   * and, like `redeemedAt`, it is *also* a predicate on the conditional `update` that spends the
   * row, because a read cannot close the window a concurrent cancel opens.
   */
  readonly cancelledAt: Date | null;
}

export class SetupCodeCredentialsRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * **Expiry, redemption and cancellation are not filtered here** — all three come back as columns
   * and the caller decides. Not a stylistic choice: the caller answers a code that never existed, an
   * expired one, a spent one and a cancelled one with the same words, and keeping the four states
   * distinct in the code is what lets that sameness be deliberate rather than accidental.
   */
  async findByCodeHash(codeSha256: string): Promise<SetupCodeCredential | undefined> {
    const rows = await this.#db
      .select({
        kind: setupCodes.kind,
        applicationAuthorizationId: setupCodes.applicationAuthorizationId,
        setupCodeId: setupCodes.id,
        vaultId: setupCodes.vaultId,
        deviceName: setupCodes.deviceName,
        sources: setupCodes.sources,
        fileFilters: setupCodes.fileFilters,
        expiresAt: setupCodes.expiresAt,
        redeemedAt: setupCodes.redeemedAt,
        cancelledAt: setupCodes.cancelledAt,
      })
      .from(setupCodes)
      .where(eq(setupCodes.codeSha256, codeSha256))
      .limit(1);
    return rows[0];
  }

  /**
   * **Cron's third chore: reclaim codes whose 24 hours are up**.
   *
   * Like the session sweep it enforces nothing — redemption already refuses an expired code, and it
   * refuses a spent one by a conditional update rather than by the row's absence. The table's own
   * comment said a spent row stays inert "until L3's cron exists"; this is it.
   *
   * **It takes the redeemed ones with it**, and that is worth saying out loud: an expired row that
   * was redeemed carries `redeemed_by_device_id`, the one link between a dashboard action and the
   * credential it created. But if "this laptop was enrolled on Tuesday" ever has to be
   * answerable, the answer is a Device-side column and not a longer life for a spent credential.
   */
  async deleteExpired(now: Date, limit: number): Promise<number> {
    const doomed = this.#db
      .select({ id: setupCodes.id })
      .from(setupCodes)
      .where(lte(setupCodes.expiresAt, now))
      .orderBy(asc(setupCodes.expiresAt))
      .limit(limit);
    const rows = await this.#db
      .delete(setupCodes)
      .where(inArray(setupCodes.id, doomed))
      .returning({ id: setupCodes.id });
    return rows.length;
  }
}
