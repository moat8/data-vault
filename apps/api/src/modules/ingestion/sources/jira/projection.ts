import { adfToMarkdown } from "./adf.js";
import { JiraBadDate, JiraIncompleteIssue } from "./errors.js";
import type { WireComment, WireHistory, WireIssue, WirePerson, WireProject, WireWorklog } from "./jira-api.js";
import type {
  JiraAttachment,
  JiraComment,
  JiraHistory,
  JiraIssueRecord,
  JiraIssueRef,
  JiraLink,
  JiraNamed,
  JiraPerson,
  JiraProjectRaw,
  JiraSite,
  JiraSprint,
  JiraStatusCategory,
  JiraWorklog,
} from "./raw.js";

/**
 * **The one-issue answer, checked whole and projected into `JiraIssueRecord`**.
 * Everything that can be wrong with an answer is decided here, before an Entity exists, so the
 * Normalizer (whose throw is the platform's, and fails every pass) never meets a bad date or a missing
 * block:
 *
 * - **A missing block is not an empty list.** `comments: []` with `total: 0` is an issue without
 *   comments; no `comment` key is `JiraIncompleteIssue("comment")`. `failFast=true` is asked, but a `200`
 *   is not trusted to be whole just for that.
 * - **Every present timestamp is a date in years 0–9999**, or `JiraBadDate(<field>)`, and leaves as
 *   ISO-8601 UTC (trap 4). A forged date is worse than a missing one (trap 14): none is invented.
 * - **A list read whole replaces the embedded one**, and is complete only if it holds at least as many
 *   distinct ids as the embedded `total` said (a list can only grow while it is read).
 */

export type JiraList = "comments" | "worklogs" | "histories";

/** A list read whole from its own endpoint; it **replaces** the embedded part. */
export interface Whole<T> {
  readonly items: readonly T[];
}

export interface WholeLists {
  readonly comments?: Whole<WireComment>;
  readonly worklogs?: Whole<WireWorklog>;
  readonly histories?: Whole<WireHistory>;
}

type Obj = Readonly<Record<string, unknown>>;

const SPRINT_FIELD = "com.pyxis.greenhopper.jira:gh-sprint";
/** In order of preference: the estimate field, then the classic one. */
const STORY_POINT_NAMES = ["Story point estimate", "Story Points"] as const;
const STATUS_CATEGORIES: readonly string[] = ["new", "indeterminate", "done", "undefined"];
const TEXT_FREE_FIELDS: readonly string[] = ["description", "environment"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}$/;

const obj = (value: unknown): Obj | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Obj) : undefined);
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

interface Checked {
  readonly names: Obj;
  readonly schema: Obj;
  readonly fields: Obj;
  readonly comments: { readonly items: readonly WireComment[]; readonly total: number };
  readonly worklogs: { readonly items: readonly WireWorklog[]; readonly total: number };
  readonly histories: { readonly items: readonly WireHistory[]; readonly total: number };
}

/** Dates are not looked at here. */
function checked(wire: WireIssue): Checked {
  const fields = obj(wire.fields);
  const names = obj(wire.names);
  const schema = obj(wire.schema);
  if (fields === undefined) throw new JiraIncompleteIssue("fields");
  if (names === undefined) throw new JiraIncompleteIssue("names");
  if (schema === undefined) throw new JiraIncompleteIssue("schema");
  for (const [block, ok] of [
    ["id", text(wire.id) !== undefined],
    ["key", text(wire.key) !== undefined],
    ["summary", typeof fields.summary === "string"],
    ["status", obj(fields.status) !== undefined],
    ["project", obj(fields.project) !== undefined],
    ["issuetype", obj(fields.issuetype) !== undefined],
    ["created", typeof fields.created === "string"],
    ["updated", typeof fields.updated === "string"],
  ] as const) {
    if (!ok) throw new JiraIncompleteIssue(block);
  }
  return {
    names,
    schema,
    fields,
    comments: counted("comment", obj(fields.comment)?.comments, obj(fields.comment)?.total),
    worklogs: counted("worklog", obj(fields.worklog)?.worklogs, obj(fields.worklog)?.total),
    histories: counted("changelog", obj(wire.changelog)?.histories, obj(wire.changelog)?.total),
  } as Checked;
}

function counted(block: string, items: unknown, total: unknown): { readonly items: readonly unknown[]; readonly total: number } {
  // A `total` that is negative or fractional would pass `completely` for any list: whole or nothing.
  if (!Array.isArray(items) || typeof total !== "number" || !Number.isInteger(total) || total < 0) throw new JiraIncompleteIssue(block);
  return { items, total };
}

/**
 * The embedded lists shorter than their `total` — the ones to read whole. Checks completeness first, so
 * an answer that is missing a block fails **before** any overflow request is made.
 */
export function overflowNeeded(wire: WireIssue): readonly JiraList[] {
  const { comments, worklogs, histories } = checked(wire);
  const lists: [JiraList, { readonly items: readonly unknown[]; readonly total: number }][] = [
    ["comments", comments],
    ["worklogs", worklogs],
    ["histories", histories],
  ];
  return lists.filter(([, list]) => list.items.length < list.total).map(([name]) => name);
}

/** The sprint and story-point custom fields of a site, named by `names` and `schema` — no `/field` call. */
export function jiraCustomFields(
  names: Readonly<Record<string, string>>,
  schema: Readonly<Record<string, { readonly custom?: string; readonly type?: string }>>,
): { readonly sprint?: string; readonly storyPoints?: string } {
  const sprint = Object.keys(schema).find((key) => schema[key]?.custom === SPRINT_FIELD);
  const isNumber = (key: string): boolean => schema[key]?.type === "number";
  let storyPoints: string | undefined;
  for (const wanted of STORY_POINT_NAMES) {
    storyPoints = Object.keys(names).find((key) => names[key] === wanted && isNumber(key));
    if (storyPoints !== undefined) break;
  }
  return { ...(sprint === undefined ? {} : { sprint }), ...(storyPoints === undefined ? {} : { storyPoints }) };
}

export function projectJiraIssue(wire: WireIssue, whole: WholeLists, site: JiraSite): JiraIssueRecord {
  const { names, schema, fields, comments, worklogs, histories } = checked(wire);
  const key = wire.key as string;
  const custom = jiraCustomFields(names as Record<string, string>, schema as Record<string, { custom?: string; type?: string }>);

  const project = obj(fields.project) as Obj;
  const type = obj(fields.issuetype) as Obj;
  const status = obj(fields.status) as Obj;
  const category = obj(status.statusCategory)?.key;
  if (typeof category !== "string" || !STATUS_CATEGORIES.includes(category)) throw new JiraIncompleteIssue("status category");

  return {
    id: wire.id as string,
    key,
    summary: fields.summary as string,
    url: `${site.url}/browse/${key}`,
    project: { id: required(project.id, "project"), key: required(project.key, "project"), name: required(project.name, "project") },
    type: { id: required(type.id, "issuetype"), name: required(type.name, "issuetype"), subtask: type.subtask === true },
    status: { id: required(status.id, "status"), name: required(status.name, "status"), category: category as JiraStatusCategory },
    resolution: named(fields.resolution),
    priority: named(fields.priority),
    assignee: person(fields.assignee),
    reporter: person(fields.reporter),
    creator: person(fields.creator),
    labels: Array.isArray(fields.labels) ? fields.labels.filter((label): label is string => typeof label === "string") : [],
    components: (Array.isArray(fields.components) ? fields.components : []).map(named).filter(isPresent),
    parent: ref(fields.parent),
    subtasks: (Array.isArray(fields.subtasks) ? fields.subtasks : []).map(ref).filter(isPresent),
    links: (Array.isArray(fields.issuelinks) ? fields.issuelinks : []).flatMap(link),
    sprints: custom.sprint === undefined ? [] : sprints(fields[custom.sprint]),
    storyPoints: custom.storyPoints !== undefined && typeof fields[custom.storyPoints] === "number" ? (fields[custom.storyPoints] as number) : null,
    due: dueDate(fields.duedate),
    created: instant(fields.created, "created"),
    updated: instant(fields.updated, "updated"),
    resolved: optionalInstant(fields.resolutiondate, "resolutiondate"),
    description: fields.description === undefined || fields.description === null ? null : adfToMarkdown(fields.description),
    comments: completely("comments", whole.comments, comments).map(commentOf),
    worklogs: completely("worklogs", whole.worklogs, worklogs).map(worklogOf),
    history: completely("histories", whole.histories, histories).map(historyOf),
    attachments: (Array.isArray(fields.attachment) ? fields.attachment : []).map(attachmentOf),
  };
}

/** The project file's body from `project/{id}` or one `project/search` value; id, key and name are required. */
export function projectJiraProject(wire: WireProject): JiraProjectRaw["project"] {
  return {
    id: required(wire.id, "project"),
    key: required(wire.key, "project"),
    name: required(wire.name, "project"),
    description: text(wire.description) ?? null,
    lead: person(wire.lead),
  };
}

/** Is this a timestamp the census may version on and a file may show: ISO, a real day, years 0–9999. */
export function isJiraInstant(value: unknown): value is string {
  try {
    instant(value, "updated");
    return true;
  } catch {
    return false;
  }
}

const isPresent = <T>(value: T | null): value is T => value !== null;

/** A string the answer must carry. */
function required(value: unknown, block: string): string {
  const found = text(value);
  if (found === undefined) throw new JiraIncompleteIssue(block);
  return found;
}

/**
 * The list the file shows: the whole one if it was read, else the embedded; once per id; and complete —
 * at least as many distinct ids as the embedded `total` named.
 */
function completely<T extends { readonly id?: string | null }>(
  list: JiraList,
  read: Whole<T> | undefined,
  embedded: { readonly items: readonly unknown[]; readonly total: number },
): readonly T[] {
  const byId = new Map<string, T>();
  for (const item of (read?.items ?? embedded.items) as readonly T[]) {
    const id = text(item?.id);
    if (id === undefined) throw new JiraIncompleteIssue(list);
    byId.set(id, item);
  }
  if (byId.size < embedded.total) throw new JiraIncompleteIssue(list);
  return [...byId.values()];
}

/** A timestamp in years 0–9999 as ISO-8601 UTC, or `JiraBadDate(<field>)`. */
function instant(value: unknown, field: string): string {
  if (typeof value !== "string" || !ISO.test(value) || !isCalendarDay(value.slice(0, 10))) throw new JiraBadDate(field);
  const at = new Date(value);
  const year = at.getUTCFullYear();
  if (!Number.isFinite(year) || year < 0 || year > 9999) throw new JiraBadDate(field);
  return at.toISOString();
}

const optionalInstant = (value: unknown, field: string): string | null => (value === undefined || value === null ? null : instant(value, field));

/** A list item's timestamp: never absent, never invented. */
function listInstant(value: unknown, list: JiraList, field: string): string {
  if (value === undefined || value === null) throw new JiraIncompleteIssue(list);
  return instant(value, field);
}

/** `duedate` is a plain date, kept as Jira wrote it once it is a real calendar day in years 0–9999. */
function dueDate(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !PLAIN_DATE.test(value) || !isCalendarDay(value)) throw new JiraBadDate("duedate");
  return value;
}

/** `yyyy-mm-dd` that is a real day: V8 rolls `2026-02-31` over to March instead of refusing it. */
function isCalendarDay(day: string): boolean {
  const at = new Date(`${day}T00:00:00.000Z`);
  return Number.isFinite(at.getTime()) && at.toISOString().slice(0, 10) === day;
}

function person(value: unknown): JiraPerson | null {
  const one = obj(value) as WirePerson | undefined;
  return one !== undefined && typeof one.accountId === "string" ? { accountId: one.accountId, displayName: one.displayName ?? "" } : null;
}

function named(value: unknown): JiraNamed | null {
  const one = obj(value);
  return one !== undefined && text(one.id) !== undefined && text(one.name) !== undefined ? { id: one.id as string, name: one.name as string } : null;
}

function ref(value: unknown): JiraIssueRef | null {
  const one = obj(value);
  return one !== undefined && text(one.id) !== undefined && text(one.key) !== undefined ? { id: one.id as string, key: one.key as string } : null;
}

/** One `issuelinks` entry names the other issue on exactly one side. */
function link(value: unknown): readonly JiraLink[] {
  const one = obj(value);
  const type = text(obj(one?.type)?.name);
  if (one === undefined || type === undefined) return [];
  const sides = [["outward", ref(one.outwardIssue)], ["inward", ref(one.inwardIssue)]] as const;
  return sides.flatMap(([direction, other]) => (other === null ? [] : [{ type, direction, id: other.id, key: other.key }]));
}

function sprints(value: unknown): readonly JiraSprint[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const one = obj(entry);
    return typeof one?.id === "number" && typeof one.name === "string" ? [{ id: one.id, name: one.name }] : [];
  });
}

const body = (value: unknown): string => adfToMarkdown(value);

function commentOf(wire: WireComment): JiraComment {
  return {
    id: wire.id as string,
    author: person(wire.author),
    created: listInstant(wire.created, "comments", "comment created"),
    updated: listInstant(wire.updated, "comments", "comment updated"),
    body: body(wire.body),
  };
}

function worklogOf(wire: WireWorklog): JiraWorklog {
  return {
    id: wire.id as string,
    author: person(wire.author),
    started: listInstant(wire.started, "worklogs", "worklog started"),
    timeSpentSeconds: typeof wire.timeSpentSeconds === "number" ? wire.timeSpentSeconds : 0,
    comment: wire.comment === undefined || wire.comment === null ? null : body(wire.comment),
  };
}

function invalidHistory(): never {
  throw new JiraIncompleteIssue("histories");
}

function historyOf(wire: WireHistory): JiraHistory {
  return {
    id: wire.id as string,
    at: listInstant(wire.created, "histories", "history created"),
    author: person(wire.author),
    // An entry with no item list, or an item with no field, is a damaged entry — never an empty one.
    items: (Array.isArray(wire.items) ? wire.items : invalidHistory()).map((item) => {
      if (typeof item?.field !== "string") invalidHistory();
      // The edit is recorded; the text before and after is not.
      const textFree = TEXT_FREE_FIELDS.includes(item.field ?? item.fieldId ?? "");
      // `typeof`, not `?? null`: a parsed object without a `toString` key still has Object's.
      const kept = (value: unknown): string | null => (!textFree && typeof value === "string" ? value : null);
      return {
        field: item.field,
        fieldId: item.fieldId ?? null,
        from: kept(item.from),
        fromString: kept(item.fromString),
        to: kept(item.to),
        toString: kept(item.toString),
      };
    }),
  };
}

function attachmentOf(value: unknown): JiraAttachment {
  const one = obj(value) ?? {};
  return {
    id: required(one.id, "attachment"),
    filename: required(one.filename, "attachment"),
    size: typeof one.size === "number" ? one.size : 0,
    mimeType: text(one.mimeType) ?? null,
    author: person(one.author),
    created: instant(one.created, "attachment created"),
  };
}
