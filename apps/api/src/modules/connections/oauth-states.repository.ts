import type { DbExecutor } from "../../platform/db/database.js";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { type OAuthStatePurpose, type OAuthStateRow, oauthStates } from "./oauth-states.table.js";
import type { OAuthAttachmentSnapshot } from "./oauth-states.table.js";
import type { OperationRequirements } from "../ingestion/source-operation.js";

/**
 * The `oauth_states` table's **one scoped write**: starting a flow.
 *
 * Everything else this table is asked — the burn at the callback, and housekeeping's sweep — happens
 * where there is no principal and therefore no `VaultScope`, and lives in
 * [`unscoped/oauth-states.repository.ts`](./unscoped/oauth-states.repository.ts). The split is the
 * same one `modules/vault` draws for the Delivery Buffer's retention sweep, and it is a directory
 * rather than a comment so the exception is visible.
 *
 * Creating a flow is scoped because it is reached from the Dashboard API, where a session has
 * already resolved a Vault: `POST /api/dashboard/connections` and `POST /api/dashboard/connections/:id/reauthorize` both hold a
 * scope before they ever mint a `state`, and a row written outside one would be a flow whose Vault
 * nobody proved.
 */

export interface CreateOAuthStateInput {
  readonly connectionId: string;
  /** SHA-256 (hex) of the random `state`. The plaintext is never stored [`oauth-states.table.ts`]. */
  readonly stateSha256: string;
  /** The PKCE verifier, already sealed by `CredentialCipher` under `purpose: "pkce-verifier"`. */
  readonly codeVerifierEncrypted: Uint8Array;
  /** The person's own OAuth client, sealed under `purpose: "oauth-client"`, or absent for ours. */
  readonly clientEncrypted?: Uint8Array;
  /** What we **asked** for, captured now — never re-read from the plugin at callback time. */
  readonly requestedScopes: readonly string[];
  readonly attachmentSnapshot?: OAuthAttachmentSnapshot;
  readonly operationUpgrade?: {choices: {family: string; profile: string}[]; requirements: OperationRequirements[]};
  readonly purpose: OAuthStatePurpose;
  readonly expiresAt: Date;
}

export class OAuthStatesRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  async create(scope: VaultScope, input: CreateOAuthStateInput): Promise<OAuthStateRow> {
    const rows = await this.#db
      .insert(oauthStates)
      .values({
        id: newUuidV7(),
        vaultId: vaultIdFor(scope),
        connectionId: input.connectionId,
        stateSha256: input.stateSha256,
        codeVerifierEncrypted: input.codeVerifierEncrypted,
        clientEncrypted: input.clientEncrypted ?? null,
        requestedScopes: [...input.requestedScopes],
        attachmentSnapshot: input.attachmentSnapshot,
        operationUpgrade: input.operationUpgrade,
        purpose: input.purpose,
        expiresAt: input.expiresAt,
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error("oauth_states.create wrote no row");
    return row;
  }
}
