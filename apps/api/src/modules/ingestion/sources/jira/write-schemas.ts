import { z } from "zod";
import { jiraAdfSchema } from "./adf-schema.js";
import { jiraIdSchema as id, jiraString, jiraCommentSchema } from "./operation-schemas.js";
import { jiraNativeReadSchema } from "./native-read-schema.js";

// Jira REST v3 IssueUpdateDetails subset, pinned to swagger 1.8516.149; dynamic custom fields remain native JSON.
const reference = z.strictObject({id});
const issueReference = z.union([reference, z.strictObject({key: id})]);
const person = z.strictObject({accountId: id}).nullable();
const time = z.strictObject({originalEstimate: z.string().optional(), remainingEstimate: z.string().optional()}).refine(value => Object.keys(value).length > 0);
const fieldValues = {
  summary: z.string().min(1), description: jiraAdfSchema.nullable(), environment: jiraAdfSchema.nullable(),
  issuetype: reference, assignee: person, reporter: person, priority: reference.nullable(),
  labels: z.array(z.string()), components: z.array(reference), versions: z.array(reference), fixVersions: z.array(reference),
  duedate: z.iso.date().nullable(), parent: issueReference, security: reference.nullable(), timetracking: time, resolution: reference.nullable(),
};
function fieldPattern(values: object) {
  return `^(${Object.keys(values).join("|")}|customfield_[0-9]+)$`;
}
const customField = /^customfield_[0-9]+$/;
const fieldKey = z.string().regex(new RegExp(fieldPattern(fieldValues)));
const json = z.json();

function fieldMap(create: boolean) {
  const values = {...fieldValues, ...(create ? {project: issueReference} : {})};
  const shape = z.object(Object.fromEntries(Object.entries(values).map(([key, schema]) => [key, schema.optional()]))).catchall(json);
  // Inspect original own keys: Zod records skip __proto__, while the executor forwards the original JSON.
  return z.intersection(z.unknown().refine(raw => !!raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length <= 1000 && Object.entries(raw).every(([key, value]) => Object.hasOwn(values, key) ? values[key as keyof typeof values]!.safeParse(value).success : customField.test(key)), "Invalid Jira field map"), shape)
    .meta({maxProperties: 1000, propertyNames: {pattern: fieldPattern(values)}})
    .describe("At most 1000 native fields; only named system fields or customfield_[0-9]+. Custom field kinds, required values and allowed operations are enforced by Jira metadata/ACL, without automatic metadata fetching.");
}

const createFields = z.intersection(fieldMap(true), z.object({project: issueReference, issuetype: reference, summary: z.string().min(1)}).catchall(json));
export const jiraCreatedResultSchema = z.strictObject({native: z.object({id, key: id, self: z.string().optional()}).catchall(json)});

function updates(value: z.ZodType, editable = false) {
  const variants: z.ZodType[] = [z.strictObject({set: value})];
  if (value === json || value instanceof z.ZodArray) {
    const item = value instanceof z.ZodArray ? value.element : json;
    variants.push(z.strictObject({add: item}), z.strictObject({remove: item}));
  }
  if (editable) variants.push(z.strictObject({edit: time}));
  return z.array(variants.length === 1 ? variants[0]! : z.union(variants)).min(1).max(100);
}
const systemUpdates = Object.fromEntries(Object.entries(fieldValues).map(([key, value]) => [key, updates(value, key === "timetracking")]));
const customUpdates = updates(json);
const updateMap = z.intersection(z.unknown().refine(raw => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length > 1000) return false;
  let count = 0;
  return Object.entries(raw).every(([key, operations]) => {
    if (!fieldKey.safeParse(key).success || !Array.isArray(operations) || (count += operations.length) > 1000) return false;
    return (Object.hasOwn(systemUpdates, key) ? systemUpdates[key]! : customUpdates).safeParse(operations).success;
  });
}, "Invalid Jira update map, operator or field value"), z.object(Object.fromEntries(Object.entries(systemUpdates).map(([key, schema]) => [key, schema.optional()]))).catchall(customUpdates))
  .meta({maxProperties: 1000, propertyNames: {pattern: fieldPattern(fieldValues)}})
  .describe("At most 1000 native field operations, 1..100 per field. set uses the field kind; add/remove use array-item kinds or custom fields; edit is timetracking-only. Jira enforces actual field metadata operators.");

const nativeMaps = z.strictObject({fields: fieldMap(false).optional(), update: updateMap.optional()})
  .refine(body => Object.keys(body.fields ?? {}).every(key => !Object.hasOwn(body.update ?? {}, key)), "A field cannot occur in both fields and update");
const editNative = nativeMaps.refine(body => Object.keys(body.fields ?? {}).length + Object.keys(body.update ?? {}).length > 0, "At least one nonempty map is required");
const issueInput = {cloud_id: z.uuid(), issue_id_or_key: id};
export const jiraEditInputSchema = z.strictObject({...issueInput, native: editNative});
export const jiraAssignInputSchema = z.strictObject({...issueInput, account_id: id.nullable()});
export const jiraTransitionInputSchema = z.strictObject({...issueInput, transition_id: id, native: nativeMaps.optional()});
export const jiraCommentInputSchema = z.strictObject({...issueInput, native: z.strictObject({body: jiraAdfSchema, visibility: z.strictObject({type: z.enum(["group", "role"]), value: jiraString(256)}).optional()})});
export const jiraCommentResultSchema = z.strictObject({native: z.intersection(jiraNativeReadSchema("Comment"), jiraCommentSchema)});
export const jiraCreateInputSchema = z.strictObject({cloud_id: z.uuid(), native: z.strictObject({fields: createFields, update: updateMap.optional()}).refine(body => Object.keys(body.fields).every(key => !Object.hasOwn(body.update ?? {}, key)), "A field cannot occur in both fields and update")});
