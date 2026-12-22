import { platformScopeSchema } from "@moat8/contract";
import { errors } from "oidc-provider";
import { z } from "zod";

const stateError = "state must contain 1 to 512 characters";
const responseError = "Only code/query is supported";
const authorizationQuerySchema = z.object({
  redirect_uri: z.string({error: "redirect_uri is required"}).min(1, "redirect_uri is required"),
  state: z.string({error: stateError}).min(1, stateError).max(512, stateError),
  response_type: z.literal("code", {error: responseError}),
  response_mode: z.literal("query", {error: responseError}).nullable(),
  code_challenge_method: z.literal("S256", {error: "S256 is required"}),
});
const scopeSchema = z.string().transform(value => value.split(" ")).pipe(z.array(platformScopeSchema));

export const interactionParamsSchema = z.object({
  client_id: z.uuid(),
  redirect_uri: z.string(),
  scope: scopeSchema,
});

export function validateAuthorizationQuery(query: URLSearchParams): void {
  // Validate the first values without rewriting duplicates or provider-owned parameters.
  const result = authorizationQuerySchema.safeParse({
    redirect_uri: query.get("redirect_uri"),
    state: query.get("state"),
    response_type: query.get("response_type"),
    response_mode: query.get("response_mode"),
    code_challenge_method: query.get("code_challenge_method"),
  });
  if (!result.success) throw new errors.InvalidRequest(result.error.issues[0]!.message);
  if (!scopeSchema.safeParse(query.get("scope")).success) throw new errors.InvalidScope("Unsupported scope", "scope");
}
