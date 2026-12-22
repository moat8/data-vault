import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **Asana, from its docs, with invented content** [developers.asana.com/docs: `#tag/Users`,
 * `#tag/Workspaces`, `#tag/Projects`, `#tag/Sections`, `#tag/Tasks`, `#tag/Stories`].
 *
 * ⚠ What the docs could not tell us:
 * - **The body of a refused token.** The docs name `401` for a bad token and describe the error
 *   envelope generically; this fixture invents a short `errors` array in that shape.
 * - **Whether the fork's own task-listing pagination ever runs twice.** This fixture's single
 *   project has no section with tasks in it, on purpose: the fork enumerates a project's sections
 *   *and*, unconditionally, the whole project's own task list, so a section with tasks in it would
 *   be read twice. That is the fork's own behaviour, not ours to fix here, and this fixture's project
 *   has an empty section list so the read only ever asks for its tasks once.
 */

const WORKSPACE = { gid: "203549", name: "Acme Robotics" };
const PROJECT = { gid: "1201947", name: "Warehouse Automation" };

const TASKS = [
  { gid: "1201947001", name: "Calibrate the pick-and-place arm", notes: "Run the vendor's calibration routine and log the offsets.", created_at: "2025-09-10T09:00:00.000Z", modified_at: "2025-09-11T10:00:00.000Z" },
  { gid: "1201947002", name: "Order replacement grippers", notes: "", created_at: "2025-09-12T09:00:00.000Z", modified_at: "2025-09-12T09:00:00.000Z" },
];

const STORY = {
  gid: "1201947099",
  created_at: "2025-09-11T12:00:00.000Z",
  resource_subtype: "comment_added",
  created_by: { gid: "1101", name: "Ada Lovelace" },
  text: "The offsets look off by two degrees on the third axis.",
};

/** One page of `data`, the shape every plain Asana list endpoint answers (no `_paginate` here). */
const page = (data: readonly unknown[]) => ({ body: JSON.stringify({ data }) });

/** The provider's routes over a given list of tasks. */
const over = (tasks: readonly (typeof TASKS)[number][]): RouteMap => ({
  "GET /api/1.0/users/me": { body: JSON.stringify({ data: { gid: "1101", name: "Ada Lovelace", email: "ada@example.com" } }) },
  "GET /api/1.0/workspaces": page([WORKSPACE]),
  [`GET /api/1.0/workspaces/${WORKSPACE.gid}/projects`]: page([PROJECT]),
  [`GET /api/1.0/projects/${PROJECT.gid}/sections`]: page([]),
  [`GET /api/1.0/projects/${PROJECT.gid}/tasks`]: page(tasks),
  [`GET /api/1.0/tasks/${TASKS[0]!.gid}/stories`]: page([STORY]),
  [`GET /api/1.0/tasks/${TASKS[1]!.gid}/stories`]: page([]),
});

export const ASANA_FIXTURE: ExperimentalFixture = {
  routes: over(TASKS),
  unauthorized: { status: 401, body: JSON.stringify({ errors: [{ message: "Not Authorized" }] }) },
  account: { account: "1101", credentialOwner: null, accountName: "Ada Lovelace" },
  files: [
    { path: "asana/Asana 1__1101/workspace/Acme Robotics__203549.md", body: "Acme Robotics" },
    { path: "asana/Asana 1__1101/project/Warehouse Automation__1201947.md", body: "Warehouse Automation" },
    { path: "asana/Asana 1__1101/task/Calibrate the pick-and-place arm__1201947001.md", body: "log the offsets" },
    { path: "asana/Asana 1__1101/task/Order replacement grippers__1201947002.md", body: "Order replacement grippers" },
    { path: "asana/Asana 1__1101/comment/The offsets look off by two degrees on the third a...__1201947099.md", body: "off by two degrees" },
  ],
  oneRemoved: { routes: over(TASKS.slice(0, 1)), path: "asana/Asana 1__1101/task/Order replacement grippers__1201947002.md" },
};
