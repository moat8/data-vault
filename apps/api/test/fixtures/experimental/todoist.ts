import type { RecordedRequest, RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **Todoist, from its docs, with invented content** [developer.todoist.com/api/v1: `#tag/User`,
 * `#tag/Projects`, `#tag/Sections`, `#tag/Tasks`, `#tag/Comments`, `#tag/Pagination`].
 *
 * ⚠ What the docs could not tell us:
 * - **The body of a refused token.** The docs name `401` for a bad or expired token and show no body;
 *   this fixture sends a short JSON error. The fork reads only the status.
 * - **Whether a task list filtered by `project_id` pages** the same way the unfiltered one does. The
 *   fork follows `next_cursor` either way; everything here fits one page (`next_cursor: null`).
 * - **Whether an id is ever numeric** in v1. The docs show strings; the identity call accepts both.
 */

const USER = { id: "2671355", full_name: "Ada Lovelace", email: "ada@example.com", lang: "en", tz_info: { timezone: "Europe/London" } };

const PROJECT = {
  id: "6Jf8VQXxpwv56VQ7",
  name: "Analytical engine",
  color: "blue",
  parent_id: null,
  order: 1,
  is_shared: false,
  is_favorite: true,
  is_inbox_project: false,
  is_team_inbox: false,
  view_style: "list",
  url: "https://app.todoist.com/app/project/6Jf8VQXxpwv56VQ7",
};

const SECTION = { id: "6Jf8VQXxpwv56VR2", project_id: PROJECT.id, name: "Drafts", order: 1 };

const TASKS = [
  {
    id: "6Jf8VQXxpwv56VR9",
    project_id: PROJECT.id,
    section_id: SECTION.id,
    content: "Write the notes on Bernoulli numbers",
    description: "Start from Menabrea's paper and add Note G with the full table.",
    labels: ["writing"],
    priority: 4,
    order: 1,
    parent_id: null,
    creator_id: USER.id,
    assignee_id: null,
    assigner_id: null,
    created_at: "2025-09-15T09:00:00.000000Z",
    completed_at: null,
    due: { date: "2025-09-20", string: "Sep 20", is_recurring: false, timezone: null },
    deadline: null,
    duration: null,
    url: "https://app.todoist.com/app/task/6Jf8VQXxpwv56VR9",
  },
  {
    id: "6Jf8VQXxpwv56VRC",
    project_id: PROJECT.id,
    section_id: null,
    content: "Send the translation to Babbage",
    description: "",
    labels: [],
    priority: 1,
    order: 2,
    parent_id: null,
    creator_id: USER.id,
    assignee_id: null,
    assigner_id: null,
    created_at: "2025-09-16T10:30:00.000000Z",
    completed_at: null,
    due: null,
    deadline: null,
    duration: null,
    url: "https://app.todoist.com/app/task/6Jf8VQXxpwv56VRC",
  },
];

const COMMENT = {
  id: "6Jf8VQXxpwv56VRF",
  task_id: TASKS[0]!.id,
  project_id: null,
  content: "The table in Note G needs one more column.",
  posted_at: "2025-09-16T12:00:00.000000Z",
  posted_uid: USER.id,
  attachment: null,
};

/** One page of `results`, the v1 shape every list endpoint answers. */
const page = (results: readonly unknown[]) => ({ body: JSON.stringify({ results, next_cursor: null }) });

const parameter = (request: RecordedRequest, name: string): string | null =>
  new URL(request.path, "http://todoist.test").searchParams.get(name);

/** The provider's routes over a given list of tasks. */
const over = (tasks: readonly (typeof TASKS)[number][]): RouteMap => ({
  "GET /api/v1/user": { body: JSON.stringify(USER) },
  "GET /api/v1/projects": page([PROJECT]),
  "GET /api/v1/sections": (request) => page(parameter(request, "project_id") === PROJECT.id ? [SECTION] : []),
  "GET /api/v1/tasks": (request) => page(parameter(request, "project_id") === PROJECT.id ? tasks : []),
  "GET /api/v1/comments": (request) => page(parameter(request, "task_id") === COMMENT.task_id ? [COMMENT] : []),
});

export const TODOIST_FIXTURE: ExperimentalFixture = {
  routes: over(TASKS),
  unauthorized: { status: 401, body: JSON.stringify({ error: "Unauthorized" }) },
  account: { account: USER.id, credentialOwner: null, accountName: "Ada Lovelace" },
  files: [
    { path: "todoist/Todoist 1__2671355/task/Write the notes on Bernoulli numbers__6Jf8VQXxpwv56VR9.md", body: "add Note G with the full table" },
    { path: "todoist/Todoist 1__2671355/task/Send the translation to Babbage__6Jf8VQXxpwv56VRC.md", body: "Send the translation to Babbage" },
    { path: "todoist/Todoist 1__2671355/comment/The table in Note G needs one more column.__6Jf8VQXxpwv56VRF.md", body: "needs one more column" },
    { path: "todoist/Todoist 1__2671355/project/Analytical engine__6Jf8VQXxpwv56VQ7.md", body: "Analytical engine" },
    { path: "todoist/Todoist 1__2671355/section/Drafts__6Jf8VQXxpwv56VR2.md", body: "Drafts" },
  ],
  oneRemoved: { routes: over(TASKS.slice(0, 1)), path: "todoist/Todoist 1__2671355/task/Send the translation to Babbage__6Jf8VQXxpwv56VRC.md" },
};
