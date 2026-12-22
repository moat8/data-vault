/**
 * **The `Entity.raw` seam: what the read produces and what the files render**. Frozen by the scaffold — no block changes it.
 *
 * One issue is two objects of one id, `issue` (Markdown) and `issue_data` (JSON), so the census can name
 * both kinds; their raws differ only in `kind`. `JiraIssueRecord` is the JSON document's body
 * in the spec's key order, minus `schema` and `site`: every text already Markdown, every timestamp an
 * ISO-8601 UTC string the projection has checked, every person `{accountId, displayName}` or `null`.
 */

export const JIRA_PROJECT_KIND = "project";
export const JIRA_ISSUE_KIND = "issue";
export const JIRA_ISSUE_DATA_KIND = "issue_data";
export type JiraKind = typeof JIRA_PROJECT_KIND | typeof JIRA_ISSUE_KIND | typeof JIRA_ISSUE_DATA_KIND;
export type JiraIssueKind = typeof JIRA_ISSUE_KIND | typeof JIRA_ISSUE_DATA_KIND;

/** One Atlassian site the grant reaches, as `accessible-resources` names it. */
export interface JiraSite {
  readonly cloudId: string;
  readonly name: string;
  /** `https://<name>.atlassian.net` — permalinks are built from it. */
  readonly url: string;
}

export interface JiraPerson {
  readonly accountId: string;
  readonly displayName: string;
}

export interface JiraNamed {
  readonly id: string;
  readonly name: string;
}

export interface JiraIssueRef {
  readonly id: string;
  readonly key: string;
}

/** Jira's `statusCategory.key`; `undefined` is its literal key for "No Category", not a missing value. */
export type JiraStatusCategory = "new" | "indeterminate" | "done" | "undefined";

export interface JiraLink {
  /** The link type's name, `Blocks`. */
  readonly type: string;
  readonly direction: "inward" | "outward";
  /** The other issue. */
  readonly id: string;
  readonly key: string;
}

export interface JiraSprint {
  readonly id: number;
  readonly name: string;
}

export interface JiraComment {
  readonly id: string;
  readonly author: JiraPerson | null;
  readonly created: string;
  readonly updated: string;
  readonly body: string;
}

export interface JiraWorklog {
  readonly id: string;
  readonly author: JiraPerson | null;
  readonly started: string;
  readonly timeSpentSeconds: number;
  readonly comment: string | null;
}

export interface JiraHistoryItem {
  readonly field: string;
  readonly fieldId: string | null;
  /** `null` for description and environment edits: the edit is recorded, its text is not. */
  readonly from: string | null;
  readonly fromString: string | null;
  readonly to: string | null;
  readonly toString: string | null;
}

export interface JiraHistory {
  readonly id: string;
  readonly at: string;
  readonly author: JiraPerson | null;
  readonly items: readonly JiraHistoryItem[];
}

export interface JiraAttachment {
  readonly id: string;
  readonly filename: string;
  readonly size: number;
  readonly mimeType: string | null;
  readonly author: JiraPerson | null;
  readonly created: string;
}

/** The JSON twin's body, in the spec's key order. The renderer sorts the lists; the projection need not. */
export interface JiraIssueRecord {
  readonly id: string;
  readonly key: string;
  /** Untrimmed, possibly blank — the path and the heading decide what a blank one shows. */
  readonly summary: string;
  readonly url: string;
  readonly project: { readonly id: string; readonly key: string; readonly name: string };
  readonly type: { readonly id: string; readonly name: string; readonly subtask: boolean };
  readonly status: { readonly id: string; readonly name: string; readonly category: JiraStatusCategory };
  readonly resolution: JiraNamed | null;
  readonly priority: JiraNamed | null;
  readonly assignee: JiraPerson | null;
  readonly reporter: JiraPerson | null;
  readonly creator: JiraPerson | null;
  readonly labels: readonly string[];
  readonly components: readonly JiraNamed[];
  readonly parent: JiraIssueRef | null;
  readonly subtasks: readonly JiraIssueRef[];
  readonly links: readonly JiraLink[];
  readonly sprints: readonly JiraSprint[];
  readonly storyPoints: number | null;
  /** `yyyy-mm-dd`, Jira's own date-only field. */
  readonly due: string | null;
  readonly created: string;
  readonly updated: string;
  readonly resolved: string | null;
  readonly description: string | null;
  readonly comments: readonly JiraComment[];
  readonly worklogs: readonly JiraWorklog[];
  readonly history: readonly JiraHistory[];
  readonly attachments: readonly JiraAttachment[];
}

interface JiraRawBase {
  /** The Connection's provider account id — the account folder's id half. */
  readonly account: string;
  /** The Connection's frozen folder name — the account folder's readable half. */
  readonly connectionName: string;
  readonly site: JiraSite;
}

export interface JiraIssueRaw extends JiraRawBase {
  readonly kind: JiraIssueKind;
  readonly issue: JiraIssueRecord;
}

export interface JiraProjectRaw extends JiraRawBase {
  readonly kind: typeof JIRA_PROJECT_KIND;
  readonly project: {
    readonly id: string;
    readonly key: string;
    readonly name: string;
    readonly description: string | null;
    readonly lead: JiraPerson | null;
  };
}

export type JiraRaw = JiraIssueRaw | JiraProjectRaw;
