import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **ClickUp, from its docs, with invented content** [developer.clickup.com/docs: `#tag/Authorization`,
 * `#tag/Teams`, `#tag/Spaces`, `#tag/Lists`, `#tag/Tasks`, `#tag/Comments`].
 *
 * ⚠ What the docs could not tell us:
 * - **The body of a refused token.** The docs name `401` and show no body shape for it; this fixture
 *   invents a short `err`/`ECODE` envelope, which is what ClickUp's other documented errors use.
 * - **Whether `GET /task/{id}` (fetched for every task's attachments, even with none downloaded)
 *   ever fails on a task with none.** This fixture answers it `{attachments: []}` for both tasks.
 */

const TEAM = { id: "9010", name: "Acme Robotics" };
const SPACE = { id: "50010", name: "Engineering" };
const LIST = { id: "70010", name: "Backlog", content: "Sprint backlog" };

const TASK1 = { id: "80010", name: "Set up CI pipeline", date_created: "1737000000000", date_updated: "1737003600000", url: "https://app.clickup.com/t/80010", description: "Configure GitHub Actions for the build." };
const TASK2 = { id: "80011", name: "Write onboarding docs", date_created: "1737000100000", date_updated: "1737000100000", url: "https://app.clickup.com/t/80011", description: "" };

const COMMENT = { id: "90010", comment: [{ text: "Please add caching to speed this up." }], date: "1737004000000", user: { id: "u1", username: "ada" } };

const over = (tasks: readonly (typeof TASK1)[]): RouteMap => ({
  "GET /api/v2/user": { body: JSON.stringify({ user: { id: "u-501", username: "ada" } }) },
  "GET /api/v2/team": { body: JSON.stringify({ teams: [TEAM] }) },
  [`GET /api/v2/team/${TEAM.id}/space`]: { body: JSON.stringify({ spaces: [SPACE] }) },
  [`GET /api/v2/space/${SPACE.id}/folder`]: { body: JSON.stringify({ folders: [] }) },
  [`GET /api/v2/space/${SPACE.id}/list`]: { body: JSON.stringify({ lists: [LIST] }) },
  [`GET /api/v2/list/${LIST.id}/task`]: { body: JSON.stringify({ tasks }) },
  [`GET /api/v2/task/${TASK1.id}/comment`]: { body: JSON.stringify({ comments: [COMMENT] }) },
  [`GET /api/v2/task/${TASK2.id}/comment`]: { body: JSON.stringify({ comments: [] }) },
  [`GET /api/v2/task/${TASK1.id}`]: { body: JSON.stringify({ attachments: [] }) },
  [`GET /api/v2/task/${TASK2.id}`]: { body: JSON.stringify({ attachments: [] }) },
});

export const CLICKUP_FIXTURE: ExperimentalFixture = {
  routes: over([TASK1, TASK2]),
  unauthorized: { status: 401, body: JSON.stringify({ err: "Oauth token not found", ECODE: "OAUTH_025" }) },
  account: { account: "u-501", credentialOwner: null, accountName: "Acme Robotics" },
  files: [
    { path: "clickup/ClickUp 1__u-501/workspace/Acme Robotics__9010.md", body: "Acme Robotics" },
    { path: "clickup/ClickUp 1__u-501/space/Engineering__50010.md", body: "Engineering" },
    { path: "clickup/ClickUp 1__u-501/list/Backlog__70010.md", body: "Backlog" },
    { path: "clickup/ClickUp 1__u-501/task/Set up CI pipeline__80010.md", body: "Configure GitHub Actions" },
    { path: "clickup/ClickUp 1__u-501/task/Write onboarding docs__80011.md", body: "Write onboarding docs" },
    { path: "clickup/ClickUp 1__u-501/comment/Please add caching to speed this up.__90010.md", body: "add caching to speed this up" },
  ],
  oneRemoved: { routes: over([TASK1]), path: "clickup/ClickUp 1__u-501/task/Write onboarding docs__80011.md" },
};
