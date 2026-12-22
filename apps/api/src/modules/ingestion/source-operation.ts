import { sourceOperationIdSchema as operationIdSchema, sourceOperationRequirementsSchema as operationRequirementsSchema, sourcePermissionFamilySchema, sourceOutcomeDetailsSchema, type SourceOperationContract, type SourceMutationOutcome } from "@moat8/contract";
import { z } from "zod";
import type { HttpRequest, HttpResponse } from "./transport.js";

export { sourceOperationIdSchema as operationIdSchema, sourceOperationRequirementsSchema as operationRequirementsSchema } from "@moat8/contract";
export type OperationRequirements = z.infer<typeof operationRequirementsSchema>;
export interface SourcePermissionEvidence {
  readonly providerAccountId: string;
  readonly providerOwnerId: string | null;
  readonly grantedScopes?: readonly string[];
  readonly capabilities?: Readonly<Record<string, boolean>>;
}
export interface SourceOperationContext {
  readonly connectionId: string;
  readonly providerAccountId: string;
  readonly providerOwnerId: string | null;
  readonly grantedScopes: readonly string[] | null;
  readonly signal: AbortSignal;
  read(request: HttpRequest): Promise<HttpResponse>;
  recordCapabilities(facts: Readonly<Record<string, boolean>>): Promise<void>;
}
export interface SourceWriteOperationContext extends SourceOperationContext {
  /** One effectful exchange per command; evidence proves the whole command, including native batch partial. */
  mutate(request: HttpRequest, evidence: (response: {readonly status: number; readonly headers: Readonly<Record<string, string>>}) => SourceMutationOutcome | undefined): Promise<HttpResponse>;
}
export interface SourceMutationResult<R = unknown> {
  readonly outcome: SourceMutationOutcome;
  readonly result?: R;
  readonly details?: z.infer<typeof sourceOutcomeDetailsSchema>;
}
export interface SourceOperation {
  readonly description: string;
  readonly effect: "read" | "write";
  readonly inputSchema: z.ZodType;
  readonly resultSchema: z.ZodType;
  readonly requirements: OperationRequirements;
  readonly permissionProbe?: (context: SourceOperationContext) => Promise<SourcePermissionEvidence>;
  readonly permissionUpgrade?: z.infer<typeof sourcePermissionFamilySchema>;
  execute(input: unknown, context: SourceOperationContext): Promise<unknown>;
}

/** Erase the heterogeneous input type only after binding its validator to its handler. */
export function defineSourceOperation<I extends z.ZodType, R extends z.ZodType, E extends "read" | "write">(operation: {
  readonly description: string; readonly effect: E;
  readonly inputSchema: I; readonly resultSchema: R; readonly requirements: OperationRequirements;
  readonly permissionProbe?: (context: SourceOperationContext) => Promise<SourcePermissionEvidence>;
  readonly permissionUpgrade?: z.infer<typeof sourcePermissionFamilySchema>;
  readonly execute: (input: z.input<I>, context: E extends "write" ? SourceWriteOperationContext : SourceOperationContext) => Promise<E extends "write" ? SourceMutationResult<z.input<R>> : z.input<R>>;
}): SourceOperation {
  return {...operation, execute: (input, context) => operation.execute(input as z.input<I>, context as E extends "write" ? SourceWriteOperationContext : SourceOperationContext)};
}

export function validateSourceOperations(operations: Readonly<Record<string, SourceOperation>>): void {
  permissionFamilies(operations);
  for (const [id, operation] of Object.entries(operations)) {
    operationIdSchema.parse(id);
    if (operation.permissionProbe !== undefined && typeof operation.permissionProbe !== "function") throw new Error("Invalid Source permission probe");
    if (!operation.description?.trim() || !["read", "write"].includes(operation.effect) || typeof operation.execute !== "function") throw new Error("Invalid Source operation declaration");
    operationRequirementsSchema.parse(operation.requirements);
    for (const schema of [operation.inputSchema, operation.resultSchema]) {
      const seen = new Set<object>();
      const assertNoCoercion = (value: unknown): void => {
        if (!value || typeof value !== "object" || seen.has(value)) return;
        seen.add(value);
        if (value instanceof z.ZodType) {
          const def = value._zod.def as {coerce?: boolean; type: string; getter?: () => z.ZodType; catchall?: z.ZodType};
          if (def.coerce || def.type === "pipe" || def.type === "transform") throw new Error("Source schemas cannot transform native JSON");
          if (def.type === "object" && def.catchall === undefined) throw new Error("Source objects must explicitly reject or validate additional keys");
          if (def.type === "lazy") assertNoCoercion(def.getter?.());
          assertNoCoercion(def);
        } else {
          const check = value as {_zod?: {def?: {check?: string}}};
          if (check._zod?.def?.check === "overwrite") throw new Error("Source schemas cannot rewrite native values");
          for (const child of Object.values(value)) assertNoCoercion(child);
        }
      };
      assertNoCoercion(schema);
      const json = sourceOperationSchema(schema, schema === operation.inputSchema ? "input" : "output");
      const walk = (value: unknown): void => {
        if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) {
          if (key === "$ref" && (typeof child !== "string" || !child.startsWith("#"))) throw new Error("Source schemas must be self-contained");
          walk(child);
        }
      };
      walk(json);
    }
  }
}

export function permissionFamilies(operations: Readonly<Record<string, SourceOperation>>) {
  const families = new Map<string, z.infer<typeof sourcePermissionFamilySchema>>();
  for (const operation of Object.values(operations)) {
    if (!operation.permissionUpgrade) continue;
    const family = sourcePermissionFamilySchema.parse(operation.permissionUpgrade);
    if (new Set(family.profiles.map(profile => profile.id)).size !== family.profiles.length || (families.has(family.family) && JSON.stringify(families.get(family.family)) !== JSON.stringify(family))) throw new Error("Inconsistent Source permission family");
    if (family.flow === "manual" && !family.instructions) throw new Error("Manual upgrade needs owner instructions");
    families.set(family.family, family);
  }
  return [...families.values()].sort((a, b) => a.family.localeCompare(b.family));
}

export function operationPermission(requirements: OperationRequirements, scopes: readonly string[] | null, capabilities: Readonly<Record<string, boolean>> = {}): "ready" | "missing" | "unknown" {
  const alternatives = requirements.any_of.map(({all}) => all.map(requirement => requirement.kind === "provider_capability" ? (!Object.hasOwn(capabilities, requirement.value) || capabilities[requirement.value] === undefined ? "unknown" : capabilities[requirement.value] ? "ready" : "missing") : scopes === null ? "unknown" : scopes.includes(requirement.value) ? "ready" : "missing"));
  if (alternatives.some(all => all.every(state => state === "ready"))) return "ready";
  return alternatives.some(all => !all.includes("missing")) ? "unknown" : "missing";
}

export function sourceOperationContracts(plugins: readonly {readonly sourceType: string; readonly operations?: Readonly<Record<string, SourceOperation>>}[]): SourceOperationContract[] {
  return plugins.flatMap(plugin => Object.entries(plugin.operations ?? {}).map(([id, operation]) => ({source_type: plugin.sourceType, operation_id: id, effect: operation.effect, input_schema: sourceOperationSchema(operation.inputSchema, "input"), result_schema: sourceOperationSchema(operation.resultSchema, "output")})))
    .sort((a, b) => a.source_type < b.source_type ? -1 : a.source_type > b.source_type ? 1 : a.operation_id < b.operation_id ? -1 : a.operation_id > b.operation_id ? 1 : 0);
}

/** Native schemas share large subtrees (ADF); local refs keep discovery/OpenAPI bounded. */
export function sourceOperationSchema(schema: z.ZodType, io: "input" | "output") {
  return z.toJSONSchema(schema, {io, reused: "ref"});
}

/** Zod omits own __proto__ entries when parsing maps; validate those values without replacing native JSON. */
export function validSourceOperationValue(schema: z.core.$ZodType, value: unknown): boolean {
  try {return z.core.safeParse(schema, value).success && validRawEntries(schema, value);} catch {return false;}
}

function validRawEntries(schema: z.core.$ZodType, value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  const def = (schema as z.core.$ZodTypes)._zod.def;
  if (def.type === "object") {
    return Object.entries(value).every(([key, child]) => {
      const validator = Object.hasOwn(def.shape, key) ? def.shape[key] : def.catchall;
      if (!Object.hasOwn(def.shape, key) && validator?._zod.def.type === "never") return false;
      return !validator || (key === "__proto__" ? validSourceOperationValue(validator, child) : validRawEntries(validator, child));
    });
  }
  if (def.type === "record") return Object.entries(value).every(([key, child]) => key === "__proto__"
    ? z.core.safeParse(def.keyType, key).success && validSourceOperationValue(def.valueType, child)
    : validRawEntries(def.valueType, child));
  if (def.type === "array") return (value as unknown[]).every(child => validRawEntries(def.element, child));
  if (def.type === "tuple") return (value as unknown[]).every((child, index) => {
    const item = def.items[index] ?? def.rest;
    return !item || validRawEntries(item, child);
  });
  if (def.type === "union") return def.options.some(option => validSourceOperationValue(option, value));
  if (def.type === "intersection") return validRawEntries(def.left, value) && validRawEntries(def.right, value);
  if (def.type === "lazy") return validRawEntries(def.getter(), value);
  if ("innerType" in def) return validRawEntries(def.innerType, value);
  return true;
}
