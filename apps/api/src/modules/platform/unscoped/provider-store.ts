import { isUuid } from "../../../platform/db/uuid.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, gt, isNull, or, not, sql } from "drizzle-orm";
import type { Adapter, AdapterPayload } from "oidc-provider";
import type { DbExecutor } from "../../../platform/db/database.js";
import type { CredentialCipher } from "../../connections/credential-cipher.js";
import { oauthProviderState, platformApplications, applicationAuthorizations } from "../platform.table.js";
import { digest } from "./applications.repository.js";
import { devices } from "../../identity/devices.table.js";
import { setupCodes } from "../../identity/setup-codes.table.js";

export interface ProviderTransaction {
  db: DbExecutor;
  accountId?: string;
  authorizationId?: string;
  applicationId?: string;
  failed?: unknown;
  revoked?: boolean;
}
export const providerTransaction = new AsyncLocalStorage<ProviderTransaction>();

/** All provider persistence shares the request transaction, including finally/session writes. */
export class ProviderStore {
  constructor(private readonly database: () => DbExecutor, private readonly cipher: CredentialCipher) {}
  get db(): DbExecutor { return providerTransaction.getStore()?.db ?? this.database(); }
  adapter(model: string): Adapter {
    // An adapter error may be caught by the provider; poison the transaction nonetheless.
    const protect = <A extends unknown[], R>(work: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      try { return await work(...args); }
      catch (error) { const tx = providerTransaction.getStore(); if (tx) tx.failed = error; throw error; }
    };
    const read = async (id: string, byUid = false): Promise<AdapterPayload | undefined> => {
      if (model === "Client") {
        if (!isUuid(id)) return undefined;
        const [app] = await this.db.select().from(platformApplications).where(eq(platformApplications.id, id)).for("update");
        if (!app || app.disabledAt) return undefined;
        const tx = providerTransaction.getStore();
        if (tx) tx.applicationId = app.id;
        return {client_id: app.id, client_name: app.name, client_secret: app.secretHash, redirect_uris: app.callbacks,
          grant_types: app.callbacks.length ? ["authorization_code", "refresh_token"] : ["refresh_token"], response_types: app.callbacks.length ? ["code"] : [], token_endpoint_auth_method: "client_secret_basic", application_type: "web", id_token_signed_response_alg: "EdDSA"};
      }
      const lookup = and(eq(oauthProviderState.model, model), byUid ? eq(oauthProviderState.uidHash, digest(id)) : eq(oauthProviderState.idHash, digest(id)), gt(oauthProviderState.expiresAt, new Date()));
      const [reference] = await this.db.select({applicationId: oauthProviderState.applicationId}).from(oauthProviderState).where(lookup);
      const clientId = providerTransaction.getStore()?.applicationId;
      if (clientId && reference?.applicationId && reference.applicationId !== clientId) return undefined;
      // Every lifecycle writer locks the application before any of its credentials or approvals.
      if (reference?.applicationId) await this.db.select({id: platformApplications.id}).from(platformApplications).where(eq(platformApplications.id, reference.applicationId)).for("update");
      const [row] = await this.db.select().from(oauthProviderState).where(lookup).for("update");
      if (!row) return undefined;
      if (row.authorizationId) {
        const [episode] = await this.db.select().from(applicationAuthorizations).where(and(eq(applicationAuthorizations.id, row.authorizationId), isNull(applicationAuthorizations.revokedAt)));
        if (!episode) return undefined;
      }
      const payload = JSON.parse(await this.cipher.decrypt(row.payloadEncrypted, {purpose: "oauth-provider-state", model, idHash: row.idHash})) as AdapterPayload;
      if (model === "AuthorizationCode") {
        const [app] = row.applicationId ? await this.db.select().from(platformApplications).where(eq(platformApplications.id, row.applicationId)) : [];
        if (!app || app.disabledAt || !app.callbacks.includes(String(payload.redirectUri))) return undefined;
      }
      return {...payload, ...(row.accountId && model === "Interaction" ? {accountId: row.accountId} : {}), ...(row.consumedAt ? {consumed: Math.floor(row.consumedAt.getTime() / 1000)} : {})};
    };
    return {
      find: protect((id) => read(id)), findByUid: protect((id) => read(id, true)), findByUserCode: async () => undefined,
      upsert: protect(async (id, payload, expiresIn) => {
        if (model === "Client") throw new Error("Provider cannot write application registrations");
        if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error("Provider state requires bounded expiry");
        const tx = providerTransaction.getStore();
        let authorizationId = tx?.authorizationId;
        if (model === "Grant" && !authorizationId) {
          const [existing] = await this.db.select({authorizationId: oauthProviderState.authorizationId}).from(oauthProviderState).where(and(eq(oauthProviderState.model, model), eq(oauthProviderState.idHash, digest(id))));
          authorizationId = existing?.authorizationId ?? undefined;
        }
        if (payload.grantId) {
          const [grant] = await this.db.select().from(oauthProviderState).where(and(eq(oauthProviderState.model, "Grant"), eq(oauthProviderState.idHash, digest(payload.grantId)), gt(oauthProviderState.expiresAt, new Date())));
          if (!grant?.authorizationId) throw new Error("Grant has no live authorization");
          authorizationId = grant.authorizationId;
        }
        // A residual provider Session still belongs to its original Account after browser switch.
        let accountId = model === "Session" && payload.accountId ? payload.accountId : tx?.accountId ?? payload.accountId ?? payload.session?.accountId;
        let applicationId = payload.clientId ?? (typeof payload.params?.client_id === "string" ? payload.params.client_id : undefined);
        if (authorizationId) {
          const [episode] = await this.db.select().from(applicationAuthorizations).where(and(eq(applicationAuthorizations.id, authorizationId), isNull(applicationAuthorizations.revokedAt)));
          if (!episode) throw new Error("Authorization is no longer active");
          accountId = episode.accountId; applicationId = episode.applicationId;
        }
        const idHash = digest(id);
        const values = {model, idHash, payloadEncrypted: await this.cipher.encrypt(JSON.stringify(payload), {purpose: "oauth-provider-state", model, idHash}),
          expiresAt: new Date(Date.now() + expiresIn * 1000), uidHash: payload.uid ? digest(payload.uid) : null,
          grantHash: payload.grantId ? digest(payload.grantId) : null, accountId: accountId ?? null, applicationId: applicationId ?? null, authorizationId: authorizationId ?? null, updatedAt: new Date()};
        await this.db.insert(oauthProviderState).values(values).onConflictDoUpdate({target: [oauthProviderState.model, oauthProviderState.idHash], set: values});
      }),
      consume: protect(async (id) => {
        const rows = await this.db.update(oauthProviderState).set({consumedAt: new Date(), updatedAt: new Date()}).where(and(eq(oauthProviderState.model, model), eq(oauthProviderState.idHash, digest(id)), isNull(oauthProviderState.consumedAt), gt(oauthProviderState.expiresAt, new Date()))).returning({id: oauthProviderState.idHash});
        if (rows.length !== 1) throw new Error("Provider state already consumed or expired");
      }),
      destroy: protect(async (id) => {
        if (model === "Grant") await this.revokeGrant(id);
        else await this.db.delete(oauthProviderState).where(and(eq(oauthProviderState.model, model), eq(oauthProviderState.idHash, digest(id)), model === "RefreshToken" ? isNull(oauthProviderState.consumedAt) : undefined));
      }),
      revokeByGrantId: protect((id) => this.revokeGrant(id)),
    };
  }
  /** The caller holds the application's row lock in the same transaction. */
  async cancelCallback(applicationId: string, callback: string): Promise<void> {
    const now = new Date();
    for (const model of ["Interaction", "AuthorizationCode"]) {
      let after: string | undefined;
      for (;;) {
        const rows = await this.db.select().from(oauthProviderState).where(and(
          eq(oauthProviderState.applicationId, applicationId), eq(oauthProviderState.model, model),
          gt(oauthProviderState.expiresAt, now), isNull(oauthProviderState.consumedAt),
          ...(after ? [gt(oauthProviderState.idHash, after)] : []),
        )).orderBy(oauthProviderState.idHash).limit(100);
        for (const row of rows) {
          const payload = JSON.parse(await this.cipher.decrypt(row.payloadEncrypted, {purpose: "oauth-provider-state", model, idHash: row.idHash})) as AdapterPayload;
          if ((model === "Interaction" ? payload.params?.redirect_uri : payload.redirectUri) === callback)
            await this.db.delete(oauthProviderState).where(and(eq(oauthProviderState.model, model), eq(oauthProviderState.idHash, row.idHash)));
        }
        if (rows.length < 100) break;
        after = rows.at(-1)!.idHash;
      }
    }
  }
  private async revokeGrant(id: string): Promise<void> {
    const [grant] = await this.db.select({authorizationId: oauthProviderState.authorizationId}).from(oauthProviderState).where(and(eq(oauthProviderState.model, "Grant"), eq(oauthProviderState.idHash, digest(id))));
    if (grant?.authorizationId) await this.revokeAuthorization(grant.authorizationId);
  }
  /** Shared provider cleanup: caller holds the application lock and has proved its owner or episode. */
  async cancelOwnerInteractions(accountId: string, applicationId: string): Promise<void> {
    await this.db.delete(oauthProviderState).where(and(eq(oauthProviderState.model, "Interaction"),
      eq(oauthProviderState.accountId, accountId), eq(oauthProviderState.applicationId, applicationId)));
  }
  async revokeApplication(id: string): Promise<void> {
    await this.database().transaction(db => providerTransaction.run({db}, async () => {
      const [app] = await db.select().from(platformApplications).where(eq(platformApplications.id, id)).for("update");
      if (!app?.disabledAt) throw new Error("Application must be disabled before cleanup");
      const episodes = await db.select({id: applicationAuthorizations.id}).from(applicationAuthorizations).where(eq(applicationAuthorizations.applicationId, id));
      for (const episode of episodes) await this.revokeAuthorization(episode.id);
      // Also remove anonymous pending flow, which has no authorization episode yet.
      await db.delete(oauthProviderState).where(and(eq(oauthProviderState.applicationId, id),
        not(eq(oauthProviderState.model, "Session")),
        or(not(eq(oauthProviderState.model, "RefreshToken")), isNull(oauthProviderState.consumedAt))));
    }));
  }
  async revokeAuthorization(id: string): Promise<void> {
    if (!providerTransaction.getStore()) return this.database().transaction(db => providerTransaction.run({db}, () => this.revokeAuthorization(id)));
    const [episode] = await this.db.select().from(applicationAuthorizations).where(eq(applicationAuthorizations.id, id));
    if (!episode) return;
    await this.db.select({id: platformApplications.id}).from(platformApplications).where(eq(platformApplications.id, episode.applicationId)).for("update");
    const revoked = await this.db.update(applicationAuthorizations).set({revokedAt: new Date(), updatedAt: new Date()}).where(and(eq(applicationAuthorizations.id, id), isNull(applicationAuthorizations.revokedAt))).returning({id: applicationAuthorizations.id});
    if (revoked.length === 0) return;
    await this.cancelOwnerInteractions(episode.accountId, episode.applicationId);
    await this.db.delete(oauthProviderState).where(and(
      eq(oauthProviderState.authorizationId, id),
      // Spent refreshes remain recognizable until their original expiry, including after denial.
      or(not(eq(oauthProviderState.model, "RefreshToken")), isNull(oauthProviderState.consumedAt)),
    ));
    await this.db.update(setupCodes).set({cancelledAt: new Date(), updatedAt: new Date()}).where(and(eq(setupCodes.applicationAuthorizationId, id), isNull(setupCodes.redeemedAt), isNull(setupCodes.cancelledAt)));
    await this.db.update(devices).set({revokedAt: new Date(), updatedAt: new Date()}).where(and(eq(devices.applicationAuthorizationId, id), isNull(devices.revokedAt)));
    providerTransaction.getStore()!.revoked = true;
  }
  async sweep(now: Date, limit: number): Promise<number> {
    const result = await this.db.execute(sql`delete from ${oauthProviderState} where (model, id_hash) in (select model, id_hash from ${oauthProviderState} where expires_at <= ${now} order by expires_at limit ${limit} for update skip locked)`);
    return result.rowCount ?? 0;
  }
}
