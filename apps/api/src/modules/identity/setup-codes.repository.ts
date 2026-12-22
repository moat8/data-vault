import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import { ownedByVault, vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { type SetupCodeRow, setupCodes } from "./setup-codes.table.js";
import { applicationAuthorizations, platformApplications } from "../platform/platform.table.js";

/**
 * The Vault-owned half of `setup_codes`: minting one, listing the pending ones, cancelling one, and
 * spending one. Every method takes the scope first, so none
 * can be performed without naming the tenant.
 *
 * Resolving a *presented* code is the other half and lives in
 * [`unscoped/setup-code-credentials.repository.ts`](./unscoped/setup-code-credentials.repository.ts):
 * at redeem there is no tenant yet — the code is what produces one.
 *
 * **No method returns a code.** `create` takes a hash the service already computed; nothing anywhere
 * turns a stored row back into something typeable. `listPending` below is the first method here that
 * reads rows out, and its `select` names four columns by hand for exactly that reason — `code_sha256`
 * is absent from the projection rather than deleted from a row somewhere above it, so no later
 * refactor can leak it by forgetting a `delete` [the rule `manifest-files.repository.ts#page`
 * follows for the Manifest's private columns].
 */

export interface CreateSetupCodeInput {
  readonly kind?: SetupCodeRow["kind"];
  readonly applicationAuthorizationId?: string | null;
  /** SHA-256 (hex) of the normalised 12-character code. The plaintext never reaches this layer. */
  readonly codeSha256: string;
  /** Already normalised by the wire schema; `null` uses the client's own name at redeem. */
  readonly deviceName: string | null;
  readonly sources: ConnectionScope;
  /** Already normalised; `null` when the code narrows nothing. */
  readonly fileFilters: FileFilters | null;
  readonly expiresAt: Date;
}

export interface SpendSetupCodeInput {
  readonly setupCodeId: string;
  readonly deviceId: string;
  readonly at: Date;
}

/** One row of `/devices`' "waiting to be used" list. Never carries the code. */
export interface PendingSetupCode {
  readonly kind: SetupCodeRow["kind"];
  readonly application: {clientId: string; name: string} | null;
  readonly id: string;
  readonly deviceName: string | null;
  readonly sources: ConnectionScope;
  readonly fileFilters: FileFilters | null;
  readonly expiresAt: Date;
}

export class SetupCodesRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  async create(scope: VaultScope, input: CreateSetupCodeInput): Promise<SetupCodeRow> {
    const rows = await this.#db
      .insert(setupCodes)
      .values({
        id: newUuidV7(),
        vaultId: vaultIdFor(scope),
        kind: input.kind ?? "standard",
        applicationAuthorizationId: input.applicationAuthorizationId ?? null,
        codeSha256: input.codeSha256,
        deviceName: input.deviceName,
        sources: input.sources,
        fileFilters: input.fileFilters,
        expiresAt: input.expiresAt,
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error("setupCodes.create inserted no row");
    return row;
  }

  /**
   * **The codes still waiting to be used**, for `GET /api/dashboard/devices`.
   *
   * "Pending" is three predicates and they are all here rather than split between this query and a
   * filter above it: unredeemed, uncancelled, and not yet expired. The last one is why `now` is a
   * parameter — the caller also computes each row's remaining lifetime from it, and two different
   * clocks deciding "is this listed" and "how long is left" is how a row appears with a negative
   * countdown on it.
   *
   * Ordered by `expires_at`, so the code closest to running out is first: these rows are minted
   * minutes apart at most, and the order that matters to a person is the deadline rather than the
   * creation.
   */
  async listPending(scope: VaultScope, now: Date): Promise<PendingSetupCode[]> {
    return this.#db
      .select({
        kind: setupCodes.kind,
        application: {clientId: platformApplications.id, name: platformApplications.name},
        id: setupCodes.id,
        deviceName: setupCodes.deviceName,
        sources: setupCodes.sources,
        fileFilters: setupCodes.fileFilters,
        expiresAt: setupCodes.expiresAt,
      })
      .from(setupCodes)
      .leftJoin(applicationAuthorizations, eq(setupCodes.applicationAuthorizationId, applicationAuthorizations.id))
      .leftJoin(platformApplications, eq(applicationAuthorizations.applicationId, platformApplications.id))
      .where(
        and(
          ownedByVault(setupCodes, scope),
          isNull(setupCodes.redeemedAt),
          isNull(setupCodes.cancelledAt),
          gt(setupCodes.expiresAt, now),
        ),
      )
      .orderBy(asc(setupCodes.expiresAt));
  }

  /**
   * **Cancelling one**  — the pending row's only action, and the reason a lost
   * code can be *replaced* rather than re-revealed.
   *
   * Shaped exactly like `DevicesRepository.revoke`, because it is the same kind of act: idempotent
   * through `coalesce`, so cancelling twice does not rewrite the moment the credential stopped being
   * offerable, and `false` only when no such row exists **in this Vault** — which is also the answer
   * another Vault's code id gets, because the scope is in the `where`.
   *
   * `redeemed_at is null` is in the predicate rather than in a check above it: a code that has
   * already produced a Device is not pending, has no row on the screen, and cancelling it would be
   * cancelling nothing. The caller turns `false` into the same `404` an unknown id gets.
   */
  async cancel(scope: VaultScope, setupCodeId: string, at: Date): Promise<boolean> {
    const rows = await this.#db
      .update(setupCodes)
      .set({ cancelledAt: sql`coalesce(${setupCodes.cancelledAt}, ${at})`, updatedAt: at })
      .where(
        and(ownedByVault(setupCodes, scope), eq(setupCodes.id, setupCodeId), isNull(setupCodes.redeemedAt)),
      )
      .returning({ id: setupCodes.id });
    return rows.length > 0;
  }

  /**
   * **Single use, enforced by the database and not by a read** — `where redeemed_at is null` is part
   * of the `update`, so two redemptions of one code in flight at once cannot both find it unspent.
   * Returns `false` when the code was already spent, and the caller answers exactly what it answers
   * for a code that never existed.
   *
   * `cancelled_at is null` rides in the same predicate for the same reason: a cancel that lands
   * between the service's read of the row and this write must win, and a check-then-write in the
   * service would leave that window open.
   */
  async spend(scope: VaultScope, input: SpendSetupCodeInput): Promise<boolean> {
    const rows = await this.#db
      .update(setupCodes)
      .set({ redeemedAt: input.at, redeemedByDeviceId: input.deviceId, updatedAt: input.at })
      .where(
        and(
          ownedByVault(setupCodes, scope),
          eq(setupCodes.id, input.setupCodeId),
          isNull(setupCodes.redeemedAt),
          isNull(setupCodes.cancelledAt),
        ),
      )
      .returning({ id: setupCodes.id });
    return rows.length > 0;
  }
}
