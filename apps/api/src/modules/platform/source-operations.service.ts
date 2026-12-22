import { sql } from "drizzle-orm";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { OauthClientRegistry } from "../connections/oauth-clients.js";
import { Injectable } from "@nestjs/common";
import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { sourceOperationCommandSchema, sourceMutationOutcomeSchema, sourceOutcomeDetailsSchema, type SourceMutationOutcome } from "@moat8/contract";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { requireAuthenticatedRequest } from "../../platform/http/principal.js";
import { ApiError } from "../../platform/http/api-error.js";
import { operationLifetime, validOperationJson, SOURCE_RESPONSE_BYTES } from "../../platform/http/source-operation-body.js";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import { CredentialsRepository } from "../connections/credentials.repository.js";
import { SourceWorkPolicy, SourceWorkBlocked } from "../billing/source-work-policy.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { SourceCatalog } from "../ingestion/source-catalog.js";
import { SourceRuntime } from "../ingestion/source-runtime.js";
import { operationIdSchema, operationPermission, sourceOperationSchema, validSourceOperationValue, type SourceOperation, type SourceOperationContext, type SourcePermissionEvidence, type SourceWriteOperationContext } from "../ingestion/source-operation.js";
import type { ConnectionRow } from "../connections/connections.table.js";
import { PlatformTokenAuthenticator } from "./platform-authenticator.js";
import { SourceOperationAdmission } from "./source-operation-admission.js";
import { SourceOperationAttemptsRepository } from "./source-operation-attempts.repository.js";
import type { OperationAttempt } from "./source-operation-attempts.table.js";

const commandSchema = sourceOperationCommandSchema;
@Injectable()
export class SourceOperationsService {
  constructor(private readonly database: DatabaseService, private readonly registry: SourceRegistry,
    private readonly sources: SourceCatalog, private readonly runtime: SourceRuntime,
    private readonly config: ConfigService, private readonly authority: PlatformTokenAuthenticator,
    private readonly admission: SourceOperationAdmission, private readonly clients: OauthClientRegistry, private readonly work: SourceWorkPolicy) {}
  private async request(req: IncomingMessage) {
    const authenticated = requireAuthenticatedRequest(req);
    if (!authenticated.platform) throw new ApiError(401, "unauthorized", "Application access token required");
    await this.admission.frequency(authenticated.platform.authorizationId);
    if (new URL(req.url ?? "/", "https://local.invalid").search) throw invalid();
    return {...authenticated, platform: authenticated.platform};
  }
  private async lookup(req: IncomingMessage, id: string) {
    const auth = await this.request(req);
    if (!z.uuid().safeParse(id).success) throw invalid();
    const row = await new ConnectionsRepository(this.database.db).findById(auth.scope, id);
    if (!row || (row.state !== "active" && row.state !== "needs_reconnect") || !Object.keys(this.registry.find(row.sourceType)?.operations ?? {}).length) throw missing();
    return {auth, row, plugin: this.registry.require(row.sourceType)};
  }
  async connections(req: IncomingMessage) {
    const {scope} = await this.request(req);
    const rows = await new ConnectionsRepository(this.database.db).list(scope);
    return {connections: rows.filter(row => (row.state === "active" || row.state === "needs_reconnect") && Object.keys(this.registry.find(row.sourceType)?.operations ?? {}).length).map(row => ({id: row.id, source_type: row.sourceType, status: row.state}))};
  }
  private async availability(scope: VaultScope, row: ConnectionRow, operation: SourceOperation) {
    if (!this.config.config.sourceOperationsEnabled) return {state: "blocked", reason_code: "source_operations_disabled"};
    if (this.sources.isSwitchedOff(row.sourceType)) return {state: "blocked", reason_code: "connection_blocked"};
    try {await this.work.assertAllowed(scope, row.id);} catch (error) {if (error instanceof SourceWorkBlocked) return {state: "blocked", reason_code: "connection_blocked"}; throw unavailable();}
    if (row.state !== "active") return {state: "reauth_required", reason_code: "connection_needs_reconnect"};
    const attachment = await new CredentialsRepository(this.database.db).attachmentIdentity(scope, row.id);
    if (!attachment) return {state: "reauth_required", reason_code: "connection_needs_reconnect"};
    if (this.requiresOAuthClient(row.sourceType)) {
      const client = this.clientFor(row.sourceType, attachment.oauthClientId);
      if (!client || client !== attachment.oauthClientId) return {state: "reauth_required", reason_code: "connection_needs_reconnect"};
    }
    const permission = operationPermission(operation.requirements, row.grantedScopes, row.operationCapabilities ?? {});
    if (permission === "missing") return {state: "upgrade_required", reason_code: "provider_permissions_missing", settings_path: `/app/sources/${row.id}`};
    if (permission === "unknown") return {state: "unknown", reason_code: "provider_permissions_unknown", settings_path: `/app/sources/${row.id}`};
    return {state: "ready"};
  }
  async catalog(req: IncomingMessage, id: string) {
    const {auth, row, plugin} = await this.lookup(req, id);
    return {connection_id: id, source_type: row.sourceType, contract_version: 1, operations: await Promise.all(Object.entries(plugin.operations!).sort(([a], [b]) => a.localeCompare(b)).map(async ([key, operation]) => ({id: key, description: operation.description, effect: operation.effect,
      input_schema: sourceOperationSchema(operation.inputSchema, "input"), result_schema: sourceOperationSchema(operation.resultSchema, "output"), requirements: operation.requirements, availability: {...await this.availability(auth.scope, row, operation), settings_path: `/app/sources/${row.id}`},
    })))};
  }
  private requiresOAuthClient(sourceType: string): boolean {
    const kind = this.registry.require(sourceType).authKind.kind;
    return kind === "oauth2-refresh" || kind === "oauth2-access-only";
  }
  private clientFor(sourceType: string, attachedClient: string | null): string | undefined {
    const auth = this.registry.require(sourceType).authKind;
    return auth.kind === "oauth2-refresh" || auth.kind === "oauth2-access-only"
      ? (auth.oauthClient.from === "config" ? this.clients.find(auth.oauthClient.key)?.clientId : attachedClient ?? undefined) : undefined;
  }
  private async live(req: IncomingMessage) {
    const auth = requireAuthenticatedRequest(req).platform;
    const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    const live = token ? await this.authority.authenticate(token) : undefined;
    if (!auth || !live || live.authorizationId !== auth.authorizationId || live.applicationId !== auth.applicationId || live.accountId !== auth.accountId || live.vaultId !== auth.vaultId || !live.scopes.includes("sources:execute")) throw new ApiError(401, "unauthorized", "Application access has ended");
  }
  async status(req: IncomingMessage, connectionId: string, operationId: string, attemptId: string) {
    const auth = await this.request(req);
    if (!z.uuid().safeParse(connectionId).success || !z.uuid().safeParse(attemptId).success || !operationIdSchema.safeParse(operationId).success) throw invalid();
    const row = await new SourceOperationAttemptsRepository(this.database.db).status(auth.scope, {authorizationId: auth.platform.authorizationId, connectionId, operationId}, attemptId);
    if (!row) throw missing();
    await this.live(req);
    return attemptResponse(row);
  }
  async invoke(req: IncomingMessage, id: string, operationId: string, body: unknown) {
    const auth = await this.request(req);
    if (!z.uuid().safeParse(id).success || !operationIdSchema.safeParse(operationId).success) throw invalid();
    const row = await new ConnectionsRepository(this.database.db).findById(auth.scope, id);
    if (!row) throw missing();
    const operations = this.registry.find(row.sourceType)?.operations ?? {};
    const operation = Object.hasOwn(operations, operationId) ? operations[operationId] : undefined;
    const parsed = commandSchema.safeParse(body);
    const input = parsed.success ? (body as {input: unknown}).input : undefined;
    if (!parsed.success || Object.keys(body as object).length !== 1 || !Object.hasOwn(body as object, "input") || !validOperationJson(body) || (operation && !validSourceOperationValue(operation.inputSchema, input))) throw invalid();
    const journal = new SourceOperationAttemptsRepository(this.database.db);
    const binding = {authorizationId: auth.platform.authorizationId, connectionId: id, operationId};
    const key = req.headers["idempotency-key"];
    if (operation?.effect !== "read" && (key !== undefined || operation?.effect === "write")) {
      if (typeof key !== "string" || !/^[\x20-\x7e]{1,128}$/.test(key) || req.rawHeaders.filter((header, index) => index % 2 === 0 && header.toLowerCase() === "idempotency-key").length !== 1) throw invalid();
      const replay = await journal.lookup(auth.scope, binding, key, input, this.config.config.sourceOperationsJournalKey);
      if (replay) {await this.live(req); return attemptResponse(replay);}
    }
    if (!operation) throw missing();
    if (!this.config.config.sourceOperationsEnabled) throw unavailable();
    const lifetime = operationLifetime(req);
    if (!lifetime) throw unavailable();
    const original = await new CredentialsRepository(this.database.db).attachmentIdentity(auth.scope, id);
    if (!original || !row.connectedAt || !row.providerAccountId) throw reconnect();
    const clientId = this.clientFor(row.sourceType, original.oauthClientId);
    if (this.requiresOAuthClient(row.sourceType) && (!clientId || !original.oauthClientId || original.oauthClientId !== clientId)) throw reconnect();
    const lease = await this.admission.acquire(auth.platform.authorizationId, id, lifetime.deadline);
    let grantedScopes = row.grantedScopes;
    const scopesRequired = operation.requirements.any_of.every(({all}) => all.some(requirement => requirement.kind === "oauth_scope"));
    let probing = !!operation.permissionProbe && row.grantedScopes === null && scopesRequired;
    let frozenScopes: string | undefined;
    let credentialRevision: string | undefined;
    let attempt: OperationAttempt | undefined;
    let dispatched = false;
    let mutationRequested = false;
    let proven: SourceMutationOutcome | undefined;
    const admit = async () => {
      if (lifetime.signal.aborted || Date.now() >= lifetime.deadline) throw unavailable();
      if (!this.config.config.sourceOperationsEnabled) throw unavailable();
      await this.live(req);
      const current = await new ConnectionsRepository(this.database.db).findById(auth.scope, id);
      const credential = await new CredentialsRepository(this.database.db).attachmentIdentity(auth.scope, id);
      if (!current || current.state !== "active" || current.connectedAt?.getTime() !== row.connectedAt?.getTime() || current.sourceType !== row.sourceType || current.providerAccountId !== row.providerAccountId || current.credentialOwnerId !== row.credentialOwnerId || credential?.id !== original.id || credential.oauthClientId !== original.oauthClientId) throw reconnect();
      if (this.clientFor(row.sourceType, credential.oauthClientId) !== clientId) throw reconnect();
      if (credentialRevision !== undefined && credential.revision !== credentialRevision) throw reconnect();
      if (this.sources.isSwitchedOff(row.sourceType)) throw new ApiError(409, "connection_blocked", "Source is unavailable");
      await this.work.assertAllowed(auth.scope, id);
      if (frozenScopes !== undefined && frozenScopes !== scopeIdentity(current.grantedScopes)) throw new ApiError(403, "provider_permissions_unknown", "Provider grant changed during execution");
      grantedScopes = current.grantedScopes;
      const permission = operationPermission(operation.requirements, current.grantedScopes, current.operationCapabilities ?? {});
      if (permission === "missing") throw new ApiError(403, "provider_permissions_missing", "Provider permission required");
      if (!probing && permission === "unknown" && scopesRequired && current.grantedScopes === null) throw new ApiError(403, "provider_permissions_unknown", "Provider permissions are unknown");
      await lease.check();
      lifetime.signal.throwIfAborted();
    };
    const persistEvidence = async (evidence: Pick<SourcePermissionEvidence, "grantedScopes" | "capabilities">) => {
      const parsed = permissionEvidenceSchema.safeParse(evidence);
      const allowed = new Set(Object.values(operations).flatMap(op => op.requirements.any_of.flatMap(({all}) => all.filter(r => r.kind === "provider_capability").map(r => r.value))));
      if (!parsed.success || Object.keys(parsed.data.capabilities ?? {}).some(key => !allowed.has(key))) throw unavailable();
      await admit();
      await this.database.db.transaction(async tx => {
        await tx.execute(sql`set local lock_timeout = '5s'`);
        const repository = new ConnectionsRepository(tx);
        const current = await repository.lockById(auth.scope, id);
        const credential = await new CredentialsRepository(tx).attachmentIdentity(auth.scope, id);
        if (!current || current.state !== "active" || current.connectedAt?.getTime() !== row.connectedAt?.getTime() || current.sourceType !== row.sourceType || current.providerAccountId !== row.providerAccountId || current.credentialOwnerId !== row.credentialOwnerId || credential?.id !== original.id || credential.oauthClientId !== original.oauthClientId || this.clientFor(row.sourceType, credential.oauthClientId) !== clientId) throw reconnect();
        if (credential?.revision !== credentialRevision) throw reconnect();
        await admit();
        await repository.recordOperationEvidence(auth.scope, id, parsed.data);
      });
    };
    try {
      await admit();
      if (operation.effect === "write") {
        const reservation = await journal.reserve(auth.scope, {...binding, accountId: auth.platform.accountId, applicationId: auth.platform.applicationId, sourceType: row.sourceType, credentialId: original.id, attachmentAt: row.connectedAt}, key as string, input, this.config.config.sourceOperationsJournalKey, lifetime.deadline);
        if (!reservation.acquired) {await this.live(req); return attemptResponse(reservation.row);}
        attempt = reservation.row;
      }
      const http = await this.runtime.openOperation({scope: auth.scope, connection: row, signal: lifetime.signal, admit});
      credentialRevision = http.credentialRevision;
      const context: SourceOperationContext = {connectionId: id, providerAccountId: row.providerAccountId, providerOwnerId: row.credentialOwnerId, get grantedScopes() {return grantedScopes === null ? null : Object.freeze([...grantedScopes]);}, signal: lifetime.signal, read: request => http.send(request), recordCapabilities: async capabilities => {await persistEvidence({capabilities}); await admit();}};
      if (probing && grantedScopes === null) {
        const evidence = await untilCancelled(operation.permissionProbe!(context), lifetime.signal);
        const parsed = probeEvidenceSchema.safeParse(evidence);
        if (!parsed.success) throw unavailable();
        if (parsed.data.providerAccountId !== row.providerAccountId || parsed.data.providerOwnerId !== row.credentialOwnerId) throw reconnect();
        await persistEvidence({grantedScopes: parsed.data.grantedScopes, capabilities: parsed.data.capabilities});
      }
      probing = false;
      await admit();
      frozenScopes = scopeIdentity(grantedScopes);
      const writeContext: SourceWriteOperationContext = {...context, mutate: async (request, evidence) => {
        if (mutationRequested) throw unavailable();
        mutationRequested = true;
        return http.send(request, {
        beforeDispatch: async () => {await admit(); await journal.dispatch(auth.scope, attempt!); dispatched = true;},
        onResponse: async response => {const outcome = evidence(response); if (outcome) {sourceMutationOutcomeSchema.parse(outcome); proven = outcome; await journal.evidence(auth.scope, attempt!, outcome);}},
        });
      }};
      const execution = operation.execute(input, operation.effect === "write" ? writeContext : context);
      const raw = await untilCancelled(execution, lifetime.signal);
      if (attempt) {
        const mapped = z.strictObject({outcome: sourceMutationOutcomeSchema, result: z.unknown().optional(), details: sourceOutcomeDetailsSchema.optional()}).safeParse(raw);
        if (!mapped.success) throw new Error("Invalid Source outcome");
        const outcome = mapped.data.outcome;
        if (!dispatched && outcome !== "rejected" && outcome !== "conflict") throw new Error("No mutation evidence");
        proven = outcome;
        const completed = await journal.finish(auth.scope, attempt, outcome);
        if (!completed) throw unavailable();
        const result = mapped.data.result;
        const response = attemptResponse(completed);
        if (response.state === "completed" && response.failure && outcome === "partial") response.failure.details = mapped.data.details ?? {remainder: "unknown"};
        if (result !== undefined) {
          let reason = "invalid_result";
          if (validOperationJson(result) && validSourceOperationValue(operation.resultSchema, result)) {
            const available = {...response, result_available: true, result_unavailable_reason: undefined, result};
            if (Buffer.byteLength(JSON.stringify(available)) <= SOURCE_RESPONSE_BYTES) {await admit(); return available;}
            reason = "response_too_large";
          }
          await this.live(req);
          return {...response, result_unavailable_reason: reason};
        }
        await this.live(req);
        return {...response, result_unavailable_reason: "body_unavailable"};
      }
      const result = raw;
      if (!validOperationJson(result) || !validSourceOperationValue(operation.resultSchema, result)) throw new ApiError(503, "provider_unavailable", "Invalid Source response");
      const response = {state: "completed", source_type: row.sourceType, operation_id: operationId, effect: "read", outcome: "succeeded", result_available: true, result};
      if (Buffer.byteLength(JSON.stringify(response)) > SOURCE_RESPONSE_BYTES) throw new ApiError(503, "provider_unavailable", "Source response too large");
      await admit();
      return response;
    } catch (error) {
      if (!attempt && credentialRevision !== undefined) await this.runtime.operationFailure(auth.scope, row, error, credentialRevision);
      if (attempt) {
        const completed = await journal.finish(auth.scope, attempt, proven ?? (dispatched ? "unknown" : "rejected"), !dispatched ? "operation_admission_rejected" : undefined) ?? await journal.status(auth.scope, binding, attempt.id);
        await this.live(req);
        if (completed) return {...attemptResponse(completed), result_unavailable_reason: "body_unavailable"};
      }
      if (error instanceof ApiError) throw error;
      if (error instanceof SourceWorkBlocked) throw new ApiError(409, "connection_blocked", "Source work is paused");
      throw new ApiError(503, "provider_unavailable", "Source read could not complete");
    } finally {await lease.release();}
  }
}
function attemptResponse(row: OperationAttempt) {
  const base = {source_type: row.sourceType, operation_id: row.operationId, effect: "write" as const, attempt_id: row.id, dedupe_expires_at: row.dedupeExpiresAt.toISOString()};
  if (row.state !== "completed") return {state: "in_progress" as const, ...base};
  const outcome = row.outcome ?? "unknown";
  const failure: {error: string; message: string; details?: z.infer<typeof sourceOutcomeDetailsSchema>} | undefined = outcome === "succeeded" ? undefined : {error: row.reasonCode ?? {rejected: "provider_rejected", conflict: "provider_conflict", partial: "operation_partial", unknown: "operation_outcome_unknown"}[outcome], message: "Source operation outcome; reconcile before another command"};
  if (failure && outcome === "partial") failure.details = {remainder: "unknown"};
  return {state: "completed" as const, ...base, outcome, result_available: false, result_unavailable_reason: "not_retained", ...(failure ? {failure} : {})};
}
function invalid() {return new ApiError(400, "validation_failed", "Invalid Source operation request");}
function missing() {return new ApiError(404, "not_found", "Not found");}
function reconnect() {return new ApiError(409, "connection_needs_reconnect", "Connection needs reconnect");}
function unavailable() {return new ApiError(503, "source_operations_unavailable", "Source operations are unavailable");}

function scopeIdentity(scopes: readonly string[] | null): string {return JSON.stringify(scopes === null ? null : [...scopes].sort());}

async function untilCancelled<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const onAbort = () => cancel(unavailable());
  let cancel!: (error: Error) => void;
  const cancelled = new Promise<never>((_resolve, reject) => {cancel = reject;});
  signal.addEventListener("abort", onAbort, {once: true});
  if (signal.aborted) onAbort();
  try {return await Promise.race([work, cancelled]);}
  finally {signal.removeEventListener("abort", onAbort);}
}

const permissionEvidenceSchema = z.strictObject({
  grantedScopes: z.array(z.string().min(1).max(1024)).max(256).optional(),
  capabilities: z.record(z.string().min(1).max(128), z.boolean()).refine(value => Object.keys(value).length <= 128).optional(),
});
const probeEvidenceSchema = permissionEvidenceSchema.extend({providerAccountId: z.string().min(1).max(4096), providerOwnerId: z.string().min(1).max(4096).nullable()});
