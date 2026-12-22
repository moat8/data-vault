import type { VendoredEntityDump } from "../../src/modules/ingestion/vendored/vendored-entity.js";

/**
 * **Four dumps the fork itself produced, one per kind `linear` yields a Normalizer**.
 *
 * Not written by hand. Each is `LinearXEntity.from_api(<a Linear GraphQL node>)` run inside the
 * fork's own virtual environment, put through `populate_base_entity_fields_from_flags`, dumped with
 * `model_dump(mode="json")`, and given the sidecar `sources/vendored.py` gives one — so the
 * `moat8.fields` below are the vendor's own field walk, their labels and their `_format_value`,
 * rather than this repository's idea of them. The GraphQL nodes are `fake-linear.ts`'s shapes with
 * invented content; only the content is ours.
 *
 * ⚠ **Regenerating one is not a formatting exercise.** These bytes are what the golden files are
 * rendered from, so a dump that changes changes a person's files. Rebuild them the way they were
 * built — against the fork, never by editing the literal below — and read the golden diff.
 *
 * What each one is here to carry, beside being real:
 *
 * - **issue** — a body field (`description`), a `Title` field equal to the Entity's title, two
 *   breadcrumbs, and a permalink.
 * - **team** — a kind with **no** body field, and an **empty** `Parent Name` the list leaves out.
 * - **project** — an empty `Description`, and `Team Names` as the vendor's formatter renders a list
 *   (`"['Platform']"`), warts included: it is *their* rendering, called and not corrected.
 * - **comment** — a `Body Preview` equal to the title beside the `Body` it previews, and a title
 *   that is the vendor's 50-character preview of prose.
 */

export const LINEAR_ISSUE_DUMP: VendoredEntityDump = {
  entity_id: "e3a1c7d2-5b64-4f08-9a11-77c2d0e4b931",
  breadcrumbs: [
    {
      entity_id: "6c1f0b8e-2d3a-4c55-8e77-0a9b1c2d3e4f",
      name: "Platform",
      entity_type: "LinearTeamEntity",
    },
    {
      entity_id: "b2c3d4e5-6f70-4811-9223-334455667788",
      name: "Vendored Sources",
      entity_type: "LinearProjectEntity",
    },
  ],
  name: "Prove the boundary",
  created_at: "2026-03-01T09:14:00Z",
  updated_at: "2026-08-04T11:47:31Z",
  textual_representation: null,
  airweave_system_metadata: null,
  access: null,
  issue_id: "e3a1c7d2-5b64-4f08-9a11-77c2d0e4b931",
  identifier: "PLA-7",
  title: "Prove the boundary",
  created_time: "2026-03-01T09:14:00Z",
  updated_time: "2026-08-04T11:47:31Z",
  description: "Every request this Source makes is performed by the Source Runtime.\n\nThe worker holds no credential and opens no socket of its own.",
  priority: 2,
  state: "In Progress",
  completed_at: null,
  due_date: "2026-09-30",
  team_id: "6c1f0b8e-2d3a-4c55-8e77-0a9b1c2d3e4f",
  team_name: "Platform",
  project_id: "b2c3d4e5-6f70-4811-9223-334455667788",
  project_name: "Vendored Sources",
  assignee: "Mira Lang",
  web_url_value: "https://linear.app/issue/PLA-7",
  web_url: "https://linear.app/issue/PLA-7",
  moat8: {
    entityType: "LinearIssueEntity",
    fields: [
      {
        label: "Identifier",
        value: "PLA-7",
      },
      {
        label: "Title",
        value: "Prove the boundary",
      },
      {
        label: "Description",
        value: "Every request this Source makes is performed by the Source Runtime.\n\nThe worker holds no credential and opens no socket of its own.",
      },
      {
        label: "State",
        value: "In Progress",
      },
      {
        label: "Due Date",
        value: "2026-09-30",
      },
      {
        label: "Team Name",
        value: "Platform",
      },
      {
        label: "Project Name",
        value: "Vendored Sources",
      },
      {
        label: "Assignee",
        value: "Mira Lang",
      },
    ],
  },
};

export const LINEAR_TEAM_DUMP: VendoredEntityDump = {
  entity_id: "6c1f0b8e-2d3a-4c55-8e77-0a9b1c2d3e4f",
  breadcrumbs: [
    {
      entity_id: "6c1f0b8e-2d3a-4c55-8e77-0a9b1c2d3e4f",
      name: "Platform",
      entity_type: "LinearTeamEntity",
    },
  ],
  name: "Platform",
  created_at: "2025-11-02T08:00:00Z",
  updated_at: "2026-07-19T16:05:00Z",
  textual_representation: null,
  airweave_system_metadata: null,
  access: null,
  team_id: "6c1f0b8e-2d3a-4c55-8e77-0a9b1c2d3e4f",
  team_name: "Platform",
  created_time: "2025-11-02T08:00:00Z",
  updated_time: "2026-07-19T16:05:00Z",
  key: "PLA",
  description: "The runtime, the transport and the boundary.",
  color: "#5e6ad2",
  icon: null,
  private: false,
  timezone: "Europe/Berlin",
  parent_id: "",
  parent_name: "",
  issue_count: 41,
  web_url_value: "https://linear.app/team/PLA",
  web_url: "https://linear.app/team/PLA",
  moat8: {
    entityType: "LinearTeamEntity",
    fields: [
      {
        label: "Team Name",
        value: "Platform",
      },
      {
        label: "Key",
        value: "PLA",
      },
      {
        label: "Description",
        value: "The runtime, the transport and the boundary.",
      },
      {
        label: "Parent Name",
        value: "",
      },
    ],
  },
};

export const LINEAR_PROJECT_DUMP: VendoredEntityDump = {
  entity_id: "b2c3d4e5-6f70-4811-9223-334455667788",
  breadcrumbs: [
    {
      entity_id: "6c1f0b8e-2d3a-4c55-8e77-0a9b1c2d3e4f",
      name: "Platform",
      entity_type: "LinearTeamEntity",
    },
  ],
  name: "Vendored Sources",
  created_at: "2026-02-01T00:00:00Z",
  updated_at: "2026-08-01T00:00:00Z",
  textual_representation: null,
  airweave_system_metadata: null,
  access: null,
  project_id: "b2c3d4e5-6f70-4811-9223-334455667788",
  project_name: "Vendored Sources",
  created_time: "2026-02-01T00:00:00Z",
  updated_time: "2026-08-01T00:00:00Z",
  slug_id: "vendored-sources-9f2",
  description: "",
  priority: 1,
  state: "started",
  completed_at: null,
  started_at: "2026-02-10T00:00:00Z",
  target_date: "2026-12-01",
  start_date: "2026-02-10",
  team_ids: [
    "6c1f0b8e-2d3a-4c55-8e77-0a9b1c2d3e4f",
  ],
  team_names: [
    "Platform",
  ],
  progress: 0.42,
  lead: "Mira Lang",
  web_url_value: "https://linear.app/project/vendored-sources-9f2",
  web_url: "https://linear.app/project/vendored-sources-9f2",
  moat8: {
    entityType: "LinearProjectEntity",
    fields: [
      {
        label: "Project Name",
        value: "Vendored Sources",
      },
      {
        label: "Slug Id",
        value: "vendored-sources-9f2",
      },
      {
        label: "Description",
        value: "",
      },
      {
        label: "State",
        value: "started",
      },
      {
        label: "Target Date",
        value: "2026-12-01",
      },
      {
        label: "Start Date",
        value: "2026-02-10",
      },
      {
        label: "Team Names",
        value: "['Platform']",
      },
      {
        label: "Lead",
        value: "Mira Lang",
      },
    ],
  },
};

export const LINEAR_COMMENT_DUMP: VendoredEntityDump = {
  entity_id: "9d8c7b6a-5e4f-4312-8a90-112233445566",
  breadcrumbs: [
    {
      entity_id: "6c1f0b8e-2d3a-4c55-8e77-0a9b1c2d3e4f",
      name: "Platform",
      entity_type: "LinearTeamEntity",
    },
    {
      entity_id: "b2c3d4e5-6f70-4811-9223-334455667788",
      name: "Vendored Sources",
      entity_type: "LinearProjectEntity",
    },
  ],
  name: "Looks separable to me.",
  created_at: "2026-03-02T10:00:00Z",
  updated_at: "2026-03-02T10:00:00Z",
  textual_representation: null,
  airweave_system_metadata: null,
  access: null,
  comment_id: "9d8c7b6a-5e4f-4312-8a90-112233445566",
  body_preview: "Looks separable to me.",
  created_time: "2026-03-02T10:00:00Z",
  updated_time: "2026-03-02T10:00:00Z",
  issue_id: "e3a1c7d2-5b64-4f08-9a11-77c2d0e4b931",
  issue_identifier: "PLA-7",
  body: "Looks separable to me.",
  user_id: null,
  user_name: "Mira Lang",
  team_id: "6c1f0b8e-2d3a-4c55-8e77-0a9b1c2d3e4f",
  team_name: "Platform",
  project_id: "b2c3d4e5-6f70-4811-9223-334455667788",
  project_name: "Vendored Sources",
  web_url_value: "https://linear.app/issue/PLA-7#comment-9d8c7b6a-5e4f-4312-8a90-112233445566",
  web_url: "https://linear.app/issue/PLA-7#comment-9d8c7b6a-5e4f-4312-8a90-112233445566",
  moat8: {
    entityType: "LinearCommentEntity",
    fields: [
      {
        label: "Body Preview",
        value: "Looks separable to me.",
      },
      {
        label: "Issue Identifier",
        value: "PLA-7",
      },
      {
        label: "Body",
        value: "Looks separable to me.",
      },
      {
        label: "User Name",
        value: "Mira Lang",
      },
      {
        label: "Team Name",
        value: "Platform",
      },
      {
        label: "Project Name",
        value: "Vendored Sources",
      },
    ],
  },
};

