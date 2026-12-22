import { z } from "zod";
import { ApiError } from "../../../../platform/http/api-error.js";
import { defineSourceOperation, type SourceOperationContext, type SourceWriteOperationContext } from "../../source-operation.js";
import { HttpResponseError, type HttpRequest, type HttpResponse } from "../../transport.js";
import { JIRA_API_HOST } from "./config.js";
import { jiraSiteSchema, jiraSitesResultSchema } from "./operation-schemas.js";
import { jiraProjectsListInputSchema, jiraProjectsListResultSchema, jiraProjectsGetInputSchema, jiraProjectsGetResultSchema } from "./operation-schemas.js";
import { jiraIssuesSearchInputSchema, jiraIssuesSearchResultSchema } from "./operation-schemas.js";
import { jiraIssuesGetInputSchema, jiraIssuesGetResultSchema, jiraIssuePageInputSchema, jiraWorklogsListInputSchema, jiraCommentsListResultSchema, jiraWorklogsListResultSchema, jiraChangelogListResultSchema } from "./operation-schemas.js";
import { jiraCreateIssueTypesInputSchema, jiraCreateIssueTypesResultSchema, jiraCreateFieldsInputSchema, jiraCreateFieldsResultSchema } from "./operation-schemas.js";
import { jiraEditMetadataInputSchema, jiraEditMetadataResultSchema } from "./operation-schemas.js";
import { jiraTransitionsInputSchema, jiraTransitionsResultSchema } from "./operation-schemas.js";
import { jiraCreateInputSchema, jiraCreatedResultSchema, jiraEditInputSchema, jiraAssignInputSchema, jiraTransitionInputSchema, jiraCommentInputSchema, jiraCommentResultSchema } from "./write-schemas.js";

const requirements = {any_of: [{all: [{kind: "oauth_scope" as const, value: "read:jira-work"}]}]};
const writeRequirements = {any_of: [{all: [{kind: "oauth_scope" as const, value: "write:jira-work"}]}]};
const permissionUpgrade = {
  family: "jira-write", description: "Create and edit Jira issues, assign, transition and comment", flow: "oauth" as const,
  instructions: "Allow applications to change original Jira issues outside sync selection. Edits and assignment use unconditional last-write-wins: read+compare is not CAS or lost-update protection. Jira enforces required fields and action permissions. After unknown, reconcile Jira before a new key. A failed consent cannot roll back scopes already replaced by Atlassian; reconnect may be needed. The Vault updates through normal sync.",
  profiles: [{id: "write", description: "Allow Jira changes (write:jira-work); preserve existing read, identity and offline permissions", requested_scopes: ["write:jira-work"], requirements: writeRequirements}],
};
const resourceScopes = z.array(z.string());

async function sites(context: SourceOperationContext, requiredScope = "read:jira-work") {
  const response = await read(context, {method: "GET", url: `https://${JIRA_API_HOST}/oauth/token/accessible-resources`, headers: {accept: "application/json"}});
  const body: unknown = response.json();
  if (!Array.isArray(body)) throw invalidResponse();
  const found = new Map<string, z.infer<typeof jiraSiteSchema>>();
  const readable = new Set<string>();
  for (const entry of body) {
    if (!entry || typeof entry !== "object" || !resourceScopes.safeParse(entry.scopes).success) throw invalidResponse();
    const scopes: string[] = entry.scopes;
    if (!scopes.some(scope => /^(?:read|write|manage):jira-[a-z-]+$/.test(scope) || scope.endsWith(":jira"))) continue;
    const parsed = jiraSiteSchema.safeParse({cloud_id: entry.id, name: entry.name, url: entry.url});
    if (!parsed.success) throw invalidResponse();
    const previous = found.get(parsed.data.cloud_id);
    if (previous && (previous.name !== parsed.data.name || previous.url !== parsed.data.url)) throw invalidResponse();
    found.set(parsed.data.cloud_id, parsed.data);
    if (scopes.includes(requiredScope)) readable.add(parsed.data.cloud_id);
  }
  return [...found.values()].filter(site => readable.has(site.cloud_id));
}

function invalidResponse() {return new ApiError(503, "provider_unavailable", "Invalid Jira response");}
async function read(context: SourceOperationContext, request: HttpRequest) {
  try {return await context.read(request);}
  catch (error) {
    if (error instanceof HttpResponseError) {
      if (error.response.status === 403) throw new ApiError(403, "forbidden", "Jira refused access");
      if (error.response.status === 404) throw new ApiError(404, "not_found", "Jira resource is unavailable");
      if (error.response.status === 400) throw new ApiError(400, "validation_failed", "Jira refused the request");
    }
    throw error;
  }
}
function pagination(input: {start_at?: number; page_size?: number}): Record<string, string> {
  return {startAt: String(input.start_at ?? 0), maxResults: String(input.page_size ?? 100)};
}

async function leaf<R>(context: SourceOperationContext, cloudId: string, path: string, query: Record<string, string>, body?: object): Promise<{native: R}> {
  if (!(await sites(context)).some(site => site.cloud_id === cloudId)) throw new ApiError(403, "provider_permissions_missing", "Jira Site is not authorized for this operation");
  const url = new URL(`https://${JIRA_API_HOST}/ex/jira/${encodeURIComponent(cloudId)}/rest/api/3/${path}`);
  url.search = new URLSearchParams(query).toString();
  return {native: (await read(context, {method: body === undefined ? "GET" : "POST", url: url.toString(), headers: {accept: "application/json", ...(body === undefined ? {} : {"content-type": "application/json"})}, ...(body === undefined ? {} : {body: JSON.stringify(body)})})).json<R>()};
}

const refusal = z.object({errorMessages: z.array(z.string()).optional(), errors: z.record(z.string(), z.string()).optional()}).catchall(z.json())
  .refine(value => !!value.errorMessages?.length || Object.keys(value.errors ?? {}).length > 0);
async function write<R>(context: SourceWriteOperationContext, cloudId: string, command: {path: string; method: "POST" | "PUT"; body: object; status: 201 | 204; conflict?: boolean}, result: (response: HttpResponse) => R) {
  if (!(await sites(context, "write:jira-work")).some(site => site.cloud_id === cloudId)) throw new ApiError(403, "provider_permissions_missing", "Jira Site is not authorized for this operation");
  const evidence = (response: {status: number}) => response.status === command.status ? "succeeded" as const : command.conflict && response.status === 409 ? "conflict" as const : undefined;
  try {
    const response = await context.mutate({method: command.method, url: `https://${JIRA_API_HOST}/ex/jira/${encodeURIComponent(cloudId)}/rest/api/3/${command.path}`, headers: {accept: "application/json", "content-type": "application/json"}, body: JSON.stringify(command.body)}, evidence);
    return response.status === command.status ? {outcome: "succeeded" as const, result: result(response)} : {outcome: "unknown" as const};
  } catch (error) {
    if (error instanceof HttpResponseError) {
      if (evidence(error.response) === "conflict") return {outcome: "conflict" as const};
      if ([400, 401, 403, 404, 422].includes(error.response.status)) {
        let body: unknown;
        try {body = error.response.json();} catch {throw error;}
        if (refusal.safeParse(body).success) return {outcome: "rejected" as const};
      }
    }
    throw error;
  }
}

export const jiraOperations = {
  "comments.create": defineSourceOperation({
    description: "Add one native ADF1 Jira comment with optional role/group visibility; omitted visibility uses Jira's default. No Markdown/HTML conversion, comment edit/delete, property writes or linked-media fetching. HTTP201 proves creation even when result decoding fails. After unknown reconcile before a new key; same-key replay never resends. No immediate Vault publication.",
    effect: "write", inputSchema: jiraCommentInputSchema, resultSchema: jiraCommentResultSchema, requirements: writeRequirements, permissionUpgrade,
    execute: (input, context) => write(context, input.cloud_id, {method: "POST", path: `issue/${encodeURIComponent(input.issue_id_or_key)}/comment`, body: input.native, status: 201}, response => ({native: response.json<z.input<typeof jiraCommentResultSchema>["native"]>()})),
  }),
  "issues.transition": defineSourceOperation({
    description: "Execute one explicit workflow action transition_id, not a status name or destination status ID. Optional native fields/update are limited to safe transition-screen fields; Jira enforces the current workflow and ACL. Metadata does not reserve the transition. HTTP204 proves effect, without compound comments or retry. Unknown requires reconciliation; no immediate Vault publication.",
    effect: "write", inputSchema: jiraTransitionInputSchema, resultSchema: z.strictObject({}), requirements: writeRequirements, permissionUpgrade,
    execute: (input, context) => write(context, input.cloud_id, {method: "POST", path: `issue/${encodeURIComponent(input.issue_id_or_key)}/transitions`, body: {transition: {id: input.transition_id}, ...input.native}, status: 204, conflict: true}, () => ({})),
  }),
  "issues.assign": defineSourceOperation({
    description: "Assign one Jira issue using native account_id, null for unassigned or '-1' for the project default. No email, display-name lookup or fallback identity. Unconditional last-write-wins; read+compare is not CAS or lost-update protection. Jira enforces Assign Issues permission. HTTP204 proves effect; unknown requires reconciliation without resend. Vault updates through normal sync.",
    effect: "write", inputSchema: jiraAssignInputSchema, resultSchema: z.strictObject({}), requirements: writeRequirements, permissionUpgrade,
    execute: (input, context) => write(context, input.cloud_id, {method: "PUT", path: `issue/${encodeURIComponent(input.issue_id_or_key)}/assignee`, body: {accountId: input.account_id}, status: 204}, () => ({})),
  }),
  "issues.edit": defineSourceOperation({
    description: "Edit one Jira issue using native fields/update, with omitted fields unchanged and explicit native null clearing. Unconditional last-write-wins; read+compare is not CAS or lost-update protection. Jira enforces current editable field kinds/operators and ACL. HTTP204 proves effect; documented409 is conflict without merge/retry. Unknown requires reconciliation; Vault updates through normal sync.",
    effect: "write", inputSchema: jiraEditInputSchema, resultSchema: z.strictObject({}), requirements: writeRequirements, permissionUpgrade,
    execute: (input, context) => write(context, input.cloud_id, {method: "PUT", path: `issue/${encodeURIComponent(input.issue_id_or_key)}?returnIssue=false&notifyUsers=true&overrideEditableFlag=false&overrideScreenSecurity=false`, body: input.native, status: 204, conflict: true}, () => ({})),
  }),
  "issues.create": defineSourceOperation({
    description: "Create one Jira issue with explicit project/type IDs and summary, and parent for a subtask. Native custom fields/ADF are preserved; Jira enforces required fields and ACL. No compound transition/comment. HTTP201 proves creation even if the result is unavailable; after unknown reconcile before a new key. No automatic retry or immediate Vault publication.",
    effect: "write", inputSchema: jiraCreateInputSchema, resultSchema: jiraCreatedResultSchema, requirements: writeRequirements, permissionUpgrade,
    execute: (input, context) => write(context, input.cloud_id, {method: "POST", path: "issue?updateHistory=false", body: input.native, status: 201}, response => ({native: response.json<z.input<typeof jiraCreatedResultSchema>["native"]>()})),
  }),
  "transitions.list": defineSourceOperation({
    description: "Read currently available Jira workflow transitions, including transition fields by default. Unavailable and remote-only condition bypasses are disabled. An empty list does not prove issue deletion; this read does not reserve a transition or guarantee a later explicit write.",
    effect: "read", inputSchema: jiraTransitionsInputSchema, resultSchema: jiraTransitionsResultSchema, requirements,
    execute: (input, context) => leaf<z.input<typeof jiraTransitionsResultSchema>["native"]>(context, input.cloud_id, `issue/${encodeURIComponent(input.issue_id_or_key)}/transitions`, {
      ...(input.include_fields === false ? {} : {expand: "transitions.fields"}), includeUnavailableTransitions: "false", skipRemoteOnlyCondition: "false",
    }),
  }),
  "edit_metadata.get": defineSourceOperation({
    description: "Read the native editable-fields metadata map for a Jira issue with security overrides disabled. Jira enforces Edit Issues permission; metadata is preparation, not ACL reservation, CAS or a guarantee that a later explicit edit will be allowed.",
    effect: "read", inputSchema: jiraEditMetadataInputSchema, resultSchema: jiraEditMetadataResultSchema, requirements,
    execute: (input, context) => leaf<z.input<typeof jiraEditMetadataResultSchema>["native"]>(context, input.cloud_id, `issue/${encodeURIComponent(input.issue_id_or_key)}/editmeta`, {overrideEditableFlag: "false", overrideScreenSecurity: "false"}),
  }),
  "create_metadata.fields.list": defineSourceOperation({
    description: "Read one native create-field metadata array for an explicit project and issue type, preserving required fields, native schemas, operations, allowedValues and defaultValue. Jira enforces Create Issues permission; metadata does not guarantee a later write.",
    effect: "read", inputSchema: jiraCreateFieldsInputSchema, resultSchema: jiraCreateFieldsResultSchema, requirements,
    execute: (input, context) => leaf<z.input<typeof jiraCreateFieldsResultSchema>["native"]>(context, input.cloud_id, `issue/createmeta/${encodeURIComponent(input.project_id_or_key)}/issuetypes/${encodeURIComponent(input.issue_type_id)}`, pagination(input)),
  }),
  "create_metadata.issue_types.list": defineSourceOperation({
    description: "Read one native create-metadata issue-type page for a project. Jira enforces Create Issues permission; metadata does not reserve or guarantee a later write. No nested fields fetch or automatic pagination.",
    effect: "read", inputSchema: jiraCreateIssueTypesInputSchema, resultSchema: jiraCreateIssueTypesResultSchema, requirements,
    execute: (input, context) => leaf<z.input<typeof jiraCreateIssueTypesResultSchema>["native"]>(context, input.cloud_id, `issue/createmeta/${encodeURIComponent(input.project_id_or_key)}/issuetypes`, pagination(input)),
  }),
  "sites.list": defineSourceOperation({
    description: "List currently authorized Jira Sites using the current token; Site URLs are display data, and every leaf call rechecks access.",
    effect: "read", inputSchema: z.strictObject({}), resultSchema: jiraSitesResultSchema, requirements,
    execute: async (_input, context) => ({sites: await sites(context)}),
  }),
  "projects.list": defineSourceOperation({
    description: "Read one native Jira project page outside sync selection; nextPage is data and is never followed.",
    effect: "read", inputSchema: jiraProjectsListInputSchema, resultSchema: jiraProjectsListResultSchema, requirements,
    execute: (input, context) => leaf<z.input<typeof jiraProjectsListResultSchema>["native"]>(context, input.cloud_id, "project/search", {...pagination(input), ...(input.query === undefined ? {} : {query: input.query})}),
  }),
  "projects.get": defineSourceOperation({
    description: "Read a Jira project by its native ID or key after current-token Site authorization; project ACL is enforced by Jira.",
    effect: "read", inputSchema: jiraProjectsGetInputSchema, resultSchema: jiraProjectsGetResultSchema, requirements,
    execute: (input, context) => leaf<z.input<typeof jiraProjectsGetResultSchema>["native"]>(context, input.cloud_id, `project/${encodeURIComponent(input.project_id_or_key)}`, {}),
  }),
  "issues.search": defineSourceOperation({
    description: "Read one enhanced Jira JQL search page. JQL and field selectors pass through unchanged; native nextPageToken/isLast are preserved. Search indexing may lag writes; embedded lists are incomplete.",
    effect: "read", inputSchema: jiraIssuesSearchInputSchema, resultSchema: jiraIssuesSearchResultSchema, requirements,
    execute: (input, context) => leaf<z.input<typeof jiraIssuesSearchResultSchema>["native"]>(context, input.cloud_id, "search/jql", {}, {
      jql: input.jql, maxResults: input.page_size ?? 100, fields: input.fields ?? ["summary", "status", "updated"],
      ...(input.next_page_token === undefined ? {} : {nextPageToken: input.next_page_token}),
      ...(input.include_names_schema ? {expand: "names,schema"} : {}),
    }),
  }),
  "issues.get": defineSourceOperation({
    description: "Read a Jira issue preserving native ADF, custom fields, accountId and timestamps. Embedded comments/worklogs/changelog are not complete; use the separate page operations.",
    effect: "read", inputSchema: jiraIssuesGetInputSchema, resultSchema: jiraIssuesGetResultSchema, requirements,
    execute: (input, context) => leaf<z.input<typeof jiraIssuesGetResultSchema>["native"]>(context, input.cloud_id, `issue/${encodeURIComponent(input.issue_id_or_key)}`, {
      updateHistory: "false", ...(input.fields === undefined ? {} : {fields: input.fields.join(",")}), ...(input.include_names_schema ? {expand: "names,schema"} : {}),
    }),
  }),
  "comments.list": defineSourceOperation({
    description: "Read one native Jira comment page ordered by creation; visibility ACL remains upstream. No rendered-body expansion or automatic pagination.",
    effect: "read", inputSchema: jiraIssuePageInputSchema, resultSchema: jiraCommentsListResultSchema, requirements,
    execute: (input, context) => leaf<z.input<typeof jiraCommentsListResultSchema>["native"]>(context, input.cloud_id, `issue/${encodeURIComponent(input.issue_id_or_key)}/comment`, {...pagination(input), orderBy: "created"}),
  }),
  "worklogs.list": defineSourceOperation({
    description: "Read one native Jira worklog page, with optional native epoch-millisecond bounds. Time tracking and visibility permissions are enforced by Jira.",
    effect: "read", inputSchema: jiraWorklogsListInputSchema, resultSchema: jiraWorklogsListResultSchema, requirements,
    execute: (input, context) => leaf<z.input<typeof jiraWorklogsListResultSchema>["native"]>(context, input.cloud_id, `issue/${encodeURIComponent(input.issue_id_or_key)}/worklog`, {
      ...pagination(input), ...(input.started_after === undefined ? {} : {startedAfter: String(input.started_after)}), ...(input.started_before === undefined ? {} : {startedBefore: String(input.started_before)}),
    }),
  }),
  "changelog.list": defineSourceOperation({
    description: "Read one native Jira changelog page in provider oldest-first order; startAt/maxResults/values are preserved without draining subsequent pages.",
    effect: "read", inputSchema: jiraIssuePageInputSchema, resultSchema: jiraChangelogListResultSchema, requirements,
    execute: (input, context) => leaf<z.input<typeof jiraChangelogListResultSchema>["native"]>(context, input.cloud_id, `issue/${encodeURIComponent(input.issue_id_or_key)}/changelog`, pagination(input)),
  }),
};
