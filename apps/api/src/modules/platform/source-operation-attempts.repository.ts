import { createHash, createHmac, randomUUID } from "node:crypto";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { lockSourceOperationJournalKey } from "./unscoped/source-operation-journal-key.js";
import type { Database } from "../../platform/db/database.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ownedByVault, vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import { ApiError } from "../../platform/http/api-error.js";
import { sourceOperationAttempts as attempts, type MutationOutcome, type OperationAttempt, type OutcomeReason } from "./source-operation-attempts.table.js";

type AttemptScope = {authorizationId: string; connectionId: string; operationId: string};
const unavailable = () => new ApiError(503, "source_operations_unavailable", "Source operation journal is unavailable");

export class SourceOperationAttemptsRepository {
  constructor(private readonly db: Database) {}
  private where(scope: VaultScope, binding: AttemptScope) {
    return and(ownedByVault(attempts, scope), eq(attempts.authorizationId, binding.authorizationId), eq(attempts.connectionId, binding.connectionId), eq(attempts.operationId, binding.operationId), gt(attempts.dedupeExpiresAt, sql`clock_timestamp()`));
  }
  private key(secret: string | undefined) {
    if (!secret || !/^[a-fA-F0-9]{64}$/.test(secret)) throw unavailable();
    const bytes = Buffer.from(secret, "hex");
    return {id: createHash("sha256").update(bytes).digest("hex"), mac: (value: string) => createHmac("sha256", bytes).update(value).digest("hex")};
  }
  async lookup(scope: VaultScope, binding: AttemptScope, key: string, input: unknown, secret: string | undefined) {
    const hmac = this.key(secret);
    const [row] = await this.db.select().from(attempts).where(and(this.where(scope, binding), eq(attempts.keyHmac, hmac.mac(`key:${key}`))));
    if (row && row.inputHmac !== hmac.mac(canonical({source: row.sourceType, operation: binding.operationId, version: 1, input}))) throw new ApiError(409, "idempotency_key_reused", "Idempotency key was used for another input");
    return row ? this.recover(scope, row) : undefined;
  }
  async reserve(scope: VaultScope, binding: AttemptScope & {accountId: string; applicationId: string; sourceType: string; credentialId: string; attachmentAt: Date}, key: string, input: unknown, secret: string | undefined, deadline: number): Promise<{row: OperationAttempt; acquired: boolean}> {
    const hmac = this.key(secret);
    return this.db.transaction(async tx => {
      await lockSourceOperationJournalKey(tx, hmac.id);
      const keyHmac = hmac.mac(`key:${key}`);
      await tx.delete(attempts).where(and(ownedByVault(attempts, scope), eq(attempts.authorizationId, binding.authorizationId), eq(attempts.connectionId, binding.connectionId), eq(attempts.operationId, binding.operationId), eq(attempts.keyHmac, keyHmac), lte(attempts.dedupeExpiresAt, sql`clock_timestamp()`)));
      const now = new Date();
      const values = {id: newUuidV7(), vaultId: vaultIdFor(scope), ...binding, contractVersion: 1, hmacKeyId: hmac.id, keyHmac,
        inputHmac: hmac.mac(canonical({source: binding.sourceType, operation: binding.operationId, version: 1, input})), owner: randomUUID(), state: "reserved" as const,
        createdAt: now, deadline: new Date(deadline), dedupeExpiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)};
      const [inserted] = await tx.insert(attempts).values(values).onConflictDoNothing().returning();
      if (inserted) return {row: inserted, acquired: true};
      const [existing] = await tx.select().from(attempts).where(and(this.where(scope, binding), eq(attempts.keyHmac, keyHmac)));
      if (!existing) throw unavailable();
      if (existing.inputHmac !== values.inputHmac) throw new ApiError(409, "idempotency_key_reused", "Idempotency key was used for another input");
      return {row: existing, acquired: false};
    }, {isolationLevel: "read committed"});
  }
  async status(scope: VaultScope, binding: AttemptScope, id: string) {
    const [row] = await this.db.select().from(attempts).where(and(this.where(scope, binding), eq(attempts.id, id)));
    return row ? this.recover(scope, row) : undefined;
  }
  private async recover(scope: VaultScope, row: OperationAttempt): Promise<OperationAttempt> {
    if (row.state === "completed" || row.deadline.getTime() > Date.now()) return row;
    const fallback = row.state === "reserved" ? "rejected" : "unknown";
    const reason = row.state === "reserved" ? "operation_admission_rejected" : "operation_outcome_unknown";
    const [recovered] = await this.db.update(attempts).set({updatedAt: new Date(), state: "completed", outcome: sql`coalesce(${attempts.outcome}, ${fallback})`, reasonCode: sql`case when ${attempts.outcome} is null then ${reason} else ${attempts.reasonCode} end`})
      .where(and(ownedByVault(attempts, scope), eq(attempts.id, row.id), eq(attempts.owner, row.owner), eq(attempts.state, row.state), lte(attempts.deadline, sql`clock_timestamp()`))).returning();
    if (recovered) return recovered;
    const [current] = await this.db.select().from(attempts).where(and(ownedByVault(attempts, scope), eq(attempts.id, row.id)));
    if (!current) throw new ApiError(404, "not_found", "Attempt no longer retained; absence does not prove no effect");
    return current;
  }
  async dispatch(scope: VaultScope, row: OperationAttempt) {
    const [updated] = await this.db.update(attempts).set({updatedAt: new Date(), state: "dispatching"}).where(and(ownedByVault(attempts, scope), eq(attempts.id, row.id), eq(attempts.owner, row.owner), eq(attempts.credentialId, row.credentialId), eq(attempts.attachmentAt, row.attachmentAt), eq(attempts.state, "reserved"), gt(attempts.deadline, sql`clock_timestamp()`), gt(attempts.dedupeExpiresAt, sql`clock_timestamp()`))).returning({id: attempts.id});
    if (!updated) throw unavailable();
  }
  async evidence(scope: VaultScope, row: OperationAttempt, outcome: MutationOutcome) {
    await this.db.update(attempts).set({updatedAt: new Date(), outcome: sql`case when ${attempts.outcome} <> 'unknown' then ${attempts.outcome} else ${outcome} end`, reasonCode: sql`case when ${attempts.outcome} <> 'unknown' then ${attempts.reasonCode} else ${outcomeReason(outcome)} end`}).where(and(ownedByVault(attempts, scope), eq(attempts.id, row.id), eq(attempts.owner, row.owner), sql`(${attempts.state} = 'dispatching' or (${attempts.state} = 'completed' and ${attempts.outcome} = 'unknown'))`));
  }
  async finish(scope: VaultScope, row: OperationAttempt, outcome: MutationOutcome, reason = outcomeReason(outcome)) {
    // Header evidence may prove applied work before the Source proves completion of the whole command.
    const preserve = sql`${attempts.outcome} <> 'unknown' and not (${attempts.outcome} = 'partial' and ${outcome} = 'succeeded')`;
    const [updated] = await this.db.update(attempts).set({updatedAt: new Date(), state: "completed", outcome: sql`case when ${preserve} then ${attempts.outcome} else ${outcome} end`, reasonCode: sql`case when ${preserve} then ${attempts.reasonCode} else ${reason} end`}).where(and(ownedByVault(attempts, scope), eq(attempts.id, row.id), eq(attempts.owner, row.owner), sql`(${attempts.state} <> 'completed' or ${attempts.outcome} = 'unknown')`)).returning();
    return updated;
  }
}
function outcomeReason(outcome: MutationOutcome): OutcomeReason | null {
  return outcome === "succeeded" ? null : {rejected: "provider_rejected" as const, conflict: "provider_conflict" as const, partial: "operation_partial" as const, unknown: "operation_outcome_unknown" as const}[outcome];
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
