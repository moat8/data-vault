import { z } from "zod";
export const sourceOperationIdSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/);
export const sourceOperationRequirementsSchema = z.strictObject({any_of: z.array(z.strictObject({all: z.array(z.strictObject({kind: z.enum(["oauth_scope", "provider_capability"]), value: z.string().min(1)}))})).min(1)});
export const sourcePermissionFamilySchema = z.strictObject({family: sourceOperationIdSchema, description: z.string().min(1), flow: z.enum(["oauth", "manual"]), instructions: z.string().min(1).optional(),
  profiles: z.array(z.strictObject({id: sourceOperationIdSchema, description: z.string().min(1), requested_scopes: z.array(z.string().min(1)), requirements: sourceOperationRequirementsSchema})).min(1),
});
export const sourcePermissionChoicesSchema = z.array(z.strictObject({family: sourceOperationIdSchema, profile: sourceOperationIdSchema})).min(1).max(65);
export const sourcePermissionCatalogSchema = z.object({enabled: z.boolean(), families: z.array(sourcePermissionFamilySchema)});
export const sourcePermissionUpgradeResponseSchema = z.union([z.object({authorize_url: z.url()}), z.object({connection_id: z.uuid()})]);
export const sourceOperationCommandSchema = z.strictObject({input: z.json()});
export const sourceConnectionsResponseSchema = z.object({connections: z.array(z.object({id: z.uuid(), source_type: z.string(), status: z.enum(["active", "needs_reconnect"])}))});
export const sourceOperationDescriptorSchema = z.object({id: sourceOperationIdSchema, description: z.string(), effect: z.enum(["read", "write"]), input_schema: z.record(z.string(), z.json()), result_schema: z.record(z.string(), z.json()), requirements: sourceOperationRequirementsSchema,
  availability: z.object({state: z.enum(["ready", "upgrade_required", "reauth_required", "blocked", "unknown"]), reason_code: z.enum(["provider_permissions_missing", "provider_permissions_unknown", "connection_needs_reconnect", "connection_blocked", "source_operations_disabled"]).optional(), settings_path: z.string().regex(/^\/app\/sources\/[0-9a-f-]{36}$/).optional()}),
});
export const sourceOperationCatalogSchema = z.object({connection_id: z.uuid(), source_type: z.string(), contract_version: z.literal(1), operations: z.array(sourceOperationDescriptorSchema)});
export const sourceReadResponseSchema = z.strictObject({state: z.literal("completed"), source_type: z.string(), operation_id: sourceOperationIdSchema, effect: z.literal("read"), outcome: z.literal("succeeded"), result_available: z.literal(true), result: z.json()});
export const sourceMutationOutcomeSchema = z.enum(["succeeded", "rejected", "conflict", "partial", "unknown"]);
export type SourceMutationOutcome = z.infer<typeof sourceMutationOutcomeSchema>;
export const sourceOutcomeDetailsSchema = z.strictObject({remainder: z.enum(["unknown", "rejected", "none"]), confirmed_stages: z.number().int().min(0).max(100).optional(), rejected_stages: z.number().int().min(0).max(100).optional(), unknown_stages: z.number().int().min(0).max(100).optional()});
const completedWrite = {state: z.literal("completed"), source_type: z.string(), operation_id: sourceOperationIdSchema, effect: z.literal("write"), attempt_id: z.uuid(), dedupe_expires_at: z.iso.datetime()};
const availableResult = {result_available: z.literal(true), result: z.json()};
const unavailableResult = {result_available: z.literal(false), result_unavailable_reason: z.enum(["not_retained", "body_unavailable", "invalid_result", "response_too_large"])};
const unsuccessfulWrite = {outcome: z.enum(["rejected", "conflict", "partial", "unknown"]), failure: z.strictObject({error: z.enum(["provider_rejected", "provider_conflict", "operation_partial", "operation_outcome_unknown", "operation_admission_rejected"]), message: z.string(), details: sourceOutcomeDetailsSchema.optional()})};
export const sourceWriteResponseSchema = z.union([
  z.strictObject({...completedWrite, outcome: z.literal("succeeded"), ...availableResult}),
  z.strictObject({...completedWrite, outcome: z.literal("succeeded"), ...unavailableResult}),
  z.strictObject({...completedWrite, ...unsuccessfulWrite, ...availableResult}),
  z.strictObject({...completedWrite, ...unsuccessfulWrite, ...unavailableResult}),
]);
export const sourceOperationInProgressSchema = z.strictObject({state: z.literal("in_progress"), source_type: z.string(), operation_id: sourceOperationIdSchema, effect: z.literal("write"), attempt_id: z.uuid(), dedupe_expires_at: z.iso.datetime()});
export const sourceOperationCompletedResponseSchema = z.union([sourceReadResponseSchema, sourceWriteResponseSchema]);
export const sourceOperationResponseSchema = z.union([sourceOperationCompletedResponseSchema, sourceOperationInProgressSchema]);
export const sourceAttemptResponseSchema = z.union([sourceWriteResponseSchema, sourceOperationInProgressSchema]);
/** Composition supplies these schema documents to the infrastructure generator. */
export interface SourceOperationContract {
  readonly source_type: string; readonly operation_id: string; readonly effect: "read" | "write";
  readonly input_schema: Record<string, unknown>; readonly result_schema: Record<string, unknown>;
}
