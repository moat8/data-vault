import { z } from "zod";
import { jiraAdfSchema as adf } from "./adf-schema.js";
import { jiraNativeReadSchema } from "./native-read-schema.js";

/** Jira REST v3 subset, pinned to swagger-v3.v3.json 1.8516.149 (2026-11-03). */
export function jiraString(bytes: number) {
  return z.string().min(1).max(bytes).refine(value => new TextEncoder().encode(value).byteLength <= bytes, "String exceeds UTF-8 byte limit").describe(`Native string, at most ${bytes} UTF-8 bytes; no normalization`);
}
export const jiraSiteSchema = z.strictObject({
  cloud_id: z.uuid(),
  name: z.string(),
  url: jiraString(2048).refine(value => {
    try {
      const url = new URL(value);
      return /^https:\/\//i.test(value) && !/[\s\u0000-\u001f\u007f]/u.test(value) && url.protocol === "https:" && !url.username && !url.password && !value.split("/")[2]!.includes("@");
    } catch {return false;}
  }, "Site display URL must be HTTPS without credentials"),
});
export const jiraSitesResultSchema = z.strictObject({sites: z.array(jiraSiteSchema)});

export const jiraIdSchema = jiraString(256).refine(value => value !== "." && value !== "..", "Invalid Jira path segment");
const pageInput = {start_at: z.int().min(0).max(2147483647).optional(), page_size: z.int().min(1).max(100).optional()};
const siteInput = {cloud_id: z.uuid()};
const issueInput = {...siteInput, issue_id_or_key: jiraIdSchema};
export const jiraProjectsListInputSchema = z.strictObject({...siteInput, ...pageInput, query: jiraString(1024).optional()});
export const jiraProjectsGetInputSchema = z.strictObject({...siteInput, project_id_or_key: jiraIdSchema});

const json = z.json();
export const jiraProjectSchema = z.intersection(jiraNativeReadSchema("Project"), z.object({id: jiraIdSchema, key: jiraString(256), name: z.string()}).catchall(json));
const page = {startAt: z.int().nonnegative(), maxResults: z.int().nonnegative(), total: z.int().nonnegative().optional(), isLast: z.boolean().optional(), self: z.string().optional(), nextPage: z.string().optional()};
export const jiraProjectsListResultSchema = z.strictObject({native: z.intersection(jiraNativeReadSchema("PageBeanProject"), z.object({...page, values: z.array(jiraProjectSchema).max(100)}).catchall(json))});
export const jiraProjectsGetResultSchema = z.strictObject({native: jiraProjectSchema});

const fields = z.array(jiraString(256)).min(1).max(100).refine(values => new Set(values).size === values.length, "Field selectors must be unique").meta({uniqueItems: true});
const token = jiraString(4096);
export const jiraIssuesSearchInputSchema = z.strictObject({...siteInput, jql: jiraString(65536), next_page_token: token.optional(), page_size: pageInput.page_size, fields: fields.optional(), include_names_schema: z.boolean().optional()});
export const jiraIssuesGetInputSchema = z.strictObject({...issueInput, fields: fields.optional(), include_names_schema: z.boolean().optional()});
export const jiraIssuePageInputSchema = z.strictObject({...issueInput, ...pageInput});
export const jiraWorklogsListInputSchema = z.strictObject({...issueInput, ...pageInput, started_after: z.int().min(0).max(Number.MAX_SAFE_INTEGER).optional(), started_before: z.int().min(0).max(Number.MAX_SAFE_INTEGER).optional()});
const nativeObject = z.record(z.string(), json);
const person = z.object({accountId: jiraString(256).optional(), displayName: z.string().optional()}).catchall(json);
const issue = z.intersection(jiraNativeReadSchema("IssueBean"), z.object({
  id: jiraIdSchema, key: jiraString(256),
  fields: z.object({description: adf.nullable().optional(), environment: adf.nullable().optional(), updated: z.string().optional(), created: z.string().optional(), assignee: person.nullable().optional(), reporter: person.nullable().optional()}).catchall(json).optional(),
  names: z.record(z.string(), z.string()).optional(), schema: z.record(z.string(), nativeObject).optional(),
}).catchall(json));
const searchFields = {issues: z.array(issue).max(100), nextPageToken: token.optional()};
export const jiraIssuesSearchResultSchema = z.strictObject({native: z.intersection(jiraNativeReadSchema("SearchAndReconcileResults"), z.union([
  z.object({...searchFields, isLast: z.literal(true)}).catchall(json),
  z.object({...searchFields, isLast: z.literal(false), nextPageToken: token}).catchall(json),
]))});
export const jiraIssuesGetResultSchema = z.strictObject({native: issue});
export const jiraCommentSchema = z.object({id: jiraIdSchema, body: adf, author: person.optional(), updateAuthor: person.optional(), created: z.string().optional(), updated: z.string().optional(), visibility: nativeObject.optional()}).catchall(json);
const worklog = z.object({id: jiraIdSchema, comment: adf.optional(), author: person.optional(), updateAuthor: person.optional(), started: z.string().optional(), created: z.string().optional(), updated: z.string().optional(), timeSpentSeconds: z.int().nonnegative().optional()}).catchall(json);
const change = z.object({field: z.string().optional(), fieldId: z.string().optional(), fieldtype: z.string().optional(), from: z.string().nullable().optional(), fromString: z.string().nullable().optional(), to: z.string().nullable().optional(), toString: z.string().nullable().optional()}).catchall(json);
const changelog = z.object({id: jiraIdSchema, items: z.array(change), author: person.optional(), created: z.string().optional()}).catchall(json);
const countedPage = {startAt: z.int().nonnegative(), maxResults: z.int().nonnegative(), total: z.int().nonnegative()};
export const jiraCommentsListResultSchema = z.strictObject({native: z.intersection(jiraNativeReadSchema("PageOfComments"), z.object({...countedPage, comments: z.array(jiraCommentSchema).max(100)}).catchall(json))});
export const jiraWorklogsListResultSchema = z.strictObject({native: z.intersection(jiraNativeReadSchema("PageOfWorklogs"), z.object({...countedPage, worklogs: z.array(worklog).max(100)}).catchall(json))});
export const jiraChangelogListResultSchema = z.strictObject({native: z.intersection(jiraNativeReadSchema("PageBeanChangelog"), z.object({...page, values: z.array(changelog).max(100)}).catchall(json))});

export const jiraCreateIssueTypesInputSchema = z.strictObject({...siteInput, project_id_or_key: jiraIdSchema, ...pageInput});
export const jiraCreateIssueTypesResultSchema = z.strictObject({native: z.intersection(jiraNativeReadSchema("PageOfCreateMetaIssueTypes"), z.object({
  ...countedPage, issueTypes: z.array(z.object({id: jiraIdSchema, name: z.string()}).catchall(json)).max(100),
}).catchall(json))});
export const jiraCreateFieldsInputSchema = z.strictObject({...jiraCreateIssueTypesInputSchema.shape, issue_type_id: jiraIdSchema});
export const jiraCreateFieldsResultSchema = z.strictObject({native: z.intersection(jiraNativeReadSchema("PageOfCreateMetaIssueTypeWithField"), z.object({
  ...countedPage, fields: z.array(z.object({required: z.boolean(), name: z.string()}).catchall(json)).max(100),
}).catchall(json))});
export const jiraEditMetadataInputSchema = z.strictObject(issueInput);
export const jiraEditMetadataResultSchema = z.strictObject({native: z.intersection(jiraNativeReadSchema("IssueUpdateMetadata"), z.object({fields: z.record(z.string(), z.object({required: z.boolean(), name: z.string()}).catchall(json))}).catchall(json))});
export const jiraTransitionsInputSchema = z.strictObject({...issueInput, include_fields: z.boolean().optional()});
export const jiraTransitionsResultSchema = z.strictObject({native: z.object({transitions: z.array(z.intersection(jiraNativeReadSchema("IssueTransition"), z.object({id: jiraIdSchema}).catchall(json)))}).catchall(json)});
