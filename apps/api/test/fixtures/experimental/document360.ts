import type { ProviderAnswer, RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **Document360, from its docs, with invented content** [apidocs.document360.com: `getting-started`,
 * `making-your-first-request`, the ProjectVersions/Categories/Articles endpoints, `rate-limiting`].
 *
 * ⚠ What the docs could not tell us:
 * - **The HTTP status and body of a refused `api_token`.** The docs show a `success`/`errors`
 *   envelope for an API-level failure but never the status line for a bad token; this fixture assumes
 *   `401` with that same envelope — the fork's `raise_for_status` treats any non-2xx the same way
 *   regardless of body, so the exact shape does not change what the read does with it.
 * - **Whether `/ProjectVersions/{id}/categories` pages.** One page fits every category here.
 */

const PROJECT_VERSION = {
  id: "01D360PV0001",
  version_code_name: "v1",
  version_number: 1,
  is_main_version: true,
  is_public: true,
  created_at: "2025-01-01T00:00:00Z",
  modified_at: "2025-06-01T00:00:00Z",
};

const CATEGORY_ID = "01D360CT0001";

const ARTICLE_1 = {
  id: "01D360AR0001",
  title: "Installing the client",
  url: "https://docs.example.document360.io/v1/docs/installing-the-client",
  slug: "installing-the-client",
  status: 3,
  language_code: "en",
  public_version: 1,
  latest_version: 1,
};

const ARTICLE_2 = {
  id: "01D360AR0002",
  title: "Configuring your workspace",
  url: "https://docs.example.document360.io/v1/docs/configuring-your-workspace",
  slug: "configuring-your-workspace",
  status: 3,
  language_code: "en",
  public_version: 1,
  latest_version: 1,
};

const ARTICLE_1_DETAIL = {
  content: "Download the installer from the portal and run it, then sign in with your workspace key.",
  html_content: "<p>Download the installer from the portal and run it.</p>",
  authors: [{ name: "Ada Lovelace" }],
  created_at: "2025-01-02T00:00:00Z",
  modified_at: "2025-01-03T00:00:00Z",
  description: "How to install the desktop client",
};

const ARTICLE_2_DETAIL = {
  content: "Set your workspace name and timezone before inviting teammates to Document360.",
  html_content: "<p>Set your workspace name and timezone before inviting teammates.</p>",
  authors: [{ name: "Grace Hopper" }],
  created_at: "2025-01-04T00:00:00Z",
  modified_at: "2025-01-05T00:00:00Z",
  description: "How to configure your workspace",
};

const ok = (data: unknown): ProviderAnswer => ({ body: JSON.stringify({ success: true, data }) });

function categoryOf(articles: readonly unknown[]): unknown {
  return [
    {
      id: CATEGORY_ID,
      name: "Getting Started",
      description: "The onboarding category",
      parent_category_id: null,
      slug: "getting-started",
      category_type: 0,
      hidden: false,
      created_at: "2025-01-01T00:00:00Z",
      modified_at: "2025-01-01T00:00:00Z",
      articles,
      child_categories: [],
    },
  ];
}

function over(articles: readonly unknown[]): RouteMap {
  return {
    "GET /v2/ProjectVersions": ok([PROJECT_VERSION]),
    [`GET /v2/ProjectVersions/${PROJECT_VERSION.id}/categories`]: ok(categoryOf(articles)),
    [`GET /v2/Articles/${ARTICLE_1.id}/en/versions/1`]: ok(ARTICLE_1_DETAIL),
    [`GET /v2/Articles/${ARTICLE_2.id}/en/versions/1`]: ok(ARTICLE_2_DETAIL),
  };
}

// sha-256 of the shared `KEY` constant `experimental-sources.test.ts` pastes for every Source — this
// Source's identity is the key's own fingerprint, so the account segment of every path below is it.
const ACCOUNT = "f9d5df38ad6bb9c4d163d196f40a5c5ab5faa06e32aab634cfa024f313a188b8";
const CONNECTION = `Document360 1__${ACCOUNT}`;

const FILES = [
  { path: `document360/${CONNECTION}/article/Installing the client__${ARTICLE_1.id}.md`, body: "Download the installer" },
  { path: `document360/${CONNECTION}/article/Configuring your workspace__${ARTICLE_2.id}.md`, body: "Set your workspace name" },
  { path: `document360/${CONNECTION}/category/Getting Started__${CATEGORY_ID}.md`, body: "Getting Started" },
  { path: `document360/${CONNECTION}/projectversion/v1__${PROJECT_VERSION.id}.md`, body: "v1" },
];

export const DOCUMENT360_FIXTURE: ExperimentalFixture = {
  routes: over([ARTICLE_1, ARTICLE_2]),
  unauthorized: { status: 401, body: JSON.stringify({ success: false, errors: [{ error_code: "unauthorized", description: "Invalid API token" }] }) },
  account: { account: ACCOUNT, credentialOwner: null, accountName: null },
  files: FILES,
  // The second article, 01D360AR0002, deleted at the provider.
  oneRemoved: { routes: over([ARTICLE_1]), path: FILES[1]!.path },
};
