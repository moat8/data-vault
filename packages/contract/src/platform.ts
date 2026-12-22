import { z } from "zod";
import { setupCodeRequestSchema, mintSetupCodeResponseSchema } from "./dashboard-devices.js";
export const platformSetupCodeRequestSchema = setupCodeRequestSchema.strict();
export const platformSetupCodeResponseSchema = mintSetupCodeResponseSchema;
export const platformScopeSchema = z.enum(["connections:read", "devices:create", "sources:execute"]);
export const platformConnectionsResponseSchema = z.object({connections: z.array(z.object({id: z.uuid(), source_type: z.string(), name: z.string(), status: z.enum(["active", "needs_reconnect"])}))});
export const oauthConsentDetailsSchema = z.object({application: z.object({client_id: z.uuid(), name: z.string()}), scopes: z.array(platformScopeSchema),
  vault: z.object({id: z.uuid(), name: z.string()}), connected_elsewhere: z.object({vault_name: z.string()}).nullable()});
export const oauthConsentDecisionSchema = z.strictObject({approve: z.boolean()});
export const oauthConsentDecisionResponseSchema = z.object({redirect_to: z.string()});

export const dashboardAppsResponseSchema = z.object({apps: z.array(z.object({
  client_id: z.uuid(), name: z.string(), scopes: z.array(platformScopeSchema), created_at: z.iso.datetime(),
}))});
export const revokeApplicationResponseSchema = z.object({revoked: z.literal(true)});
export type DashboardApplicationWire = z.infer<typeof dashboardAppsResponseSchema>["apps"][number];
