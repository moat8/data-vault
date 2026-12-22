import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **Slab, from its docs, with invented content** [help.slab.com's API reference — `organization`,
 * `search`, `topics(ids)`, `posts(ids)`].
 *
 * ⚠ What the docs could not tell us:
 * - **The HTTP status of a refused key.** Slab's docs show GraphQL `errors` and never a status line;
 *   the fixture assumes `401`, as the fork's own `raise_for_status` would see it.
 * - **The exact `search` result shape for a comment**, beyond that it carries `content` (the search
 *   snippet) and a nested `comment` object; the fork reads both, so this fixture supplies both.
 * - **Whether `search` pages past one call** with `pageInfo.hasNextPage`; one topic, one post and one
 *   comment fit the fork's single page here.
 */

const ORGANIZATION = { id: "org_ada7", name: "Ada Corp", host: "acme.slab.com" };

const TOPIC = { id: "top_eng", name: "Engineering", description: "Engineering team wiki.", insertedAt: "2025-08-01T00:00:00.000Z", updatedAt: "2025-08-01T00:00:00.000Z" };
const POST = {
  id: "post_onboard",
  title: "Onboarding guide",
  content: [{ insert: "Welcome to the team.\n" }],
  insertedAt: "2025-09-01T00:00:00.000Z",
  updatedAt: "2025-09-01T00:00:00.000Z",
  archivedAt: null,
  publishedAt: "2025-09-01T00:00:00.000Z",
  linkAccess: "org",
  owner: { id: "user_ada", name: "Ada Lovelace", email: "ada@example.com" },
  topics: [{ id: "top_eng", name: "Engineering" }],
  banner: { original: null },
};
const COMMENT_EDGE = {
  node: {
    content: "Looks great, thanks!",
    comment: { id: "cmt_1", content: "Looks great, thanks!", insertedAt: "2025-09-02T00:00:00.000Z", author: { id: "user_grace", name: "Grace Hopper", email: "grace@example.com" } },
  },
};

function over(topicIds: readonly string[], postIds: readonly string[], commentEdges: readonly (typeof COMMENT_EDGE)[]): RouteMap {
  return {
    "POST /v1/graphql": (request) => {
      const query = (JSON.parse(request.body) as { query: string }).query;
      if (/\borganization\s*\{/.test(query)) return { body: JSON.stringify({ data: { organization: ORGANIZATION } }) };
      if (/\bsearch\s*\(/.test(query)) {
        const edges = [
          ...topicIds.map((id) => ({ node: { topic: { id } } })),
          ...postIds.map((id) => ({ node: { post: { id } } })),
          ...commentEdges,
        ];
        return { body: JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, edges } } }) };
      }
      if (/\btopics\s*\(/.test(query)) return { body: JSON.stringify({ data: { topics: topicIds.includes(TOPIC.id) ? [TOPIC] : [] } }) };
      if (/\bposts\s*\(/.test(query)) return { body: JSON.stringify({ data: { posts: postIds.includes(POST.id) ? [POST] : [] } }) };
      return { status: 400, body: JSON.stringify({ errors: [{ message: `no fixture route for query: ${query}` }] }) };
    },
  };
}

const FILES = [
  { path: "slab/Slab 1__org_ada7/post/Onboarding guide__post_onboard.md", body: "Welcome to the team." },
  { path: "slab/Slab 1__org_ada7/topic/Engineering__top_eng.md", body: "Engineering team wiki." },
  { path: "slab/Slab 1__org_ada7/comment/Looks great, thanks!__cmt_1.md", body: "Looks great, thanks!" },
];

export const SLAB_FIXTURE: ExperimentalFixture = {
  routes: over([TOPIC.id], [POST.id], [COMMENT_EDGE]),
  unauthorized: { status: 401, body: JSON.stringify({ errors: [{ message: "Invalid token" }] }) },
  account: { account: ORGANIZATION.id, credentialOwner: null, accountName: ORGANIZATION.name },
  files: FILES,
  // The comment, deleted at the provider (it only ever existed in search results).
  oneRemoved: { routes: over([TOPIC.id], [POST.id], []), path: FILES[2]!.path },
};
