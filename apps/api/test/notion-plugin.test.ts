import { describe, expect, it } from "vitest";
import { isReadOnlyGrant, oauthFlowOf } from "../src/modules/ingestion/auth-kind.js";
import { catalogEntryOf } from "../src/modules/ingestion/source-catalog.js";
import { SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import {
  NOTION_SOURCE_TYPE,
  NotionAccountUnidentifiable,
  defineNotionSource,
} from "../src/modules/ingestion/sources/notion/notion.js";
import { MAX_RESPONSE_BYTES, ResponseTooLarge } from "../src/modules/ingestion/transport.js";

/**
 * **`notion` is an ordinary Source of the catalog**.
 *
 * The declaration alone: nothing here starts a worker. A read against the fake Notion is
 * `integration/notion-read.test.ts`.
 */

const notion = defineNotionSource();

describe("the thirteen slots", () => {
  it("registers, which is where the budget's teeth and the classifier's probes are run", () => {
    expect(() => new SourceRegistry().register(notion)).not.toThrow();
  });

  it("uses a native census, prepares individual objects and offers a picker", () => {
    expect(notion.enumeration).toEqual({ kind: "census" });
    expect(notion.prepare).toBe("byObject");
    expect(notion.extractor).toMatchObject({ census: expect.any(Function), fetchObject: expect.any(Function) });
    // Two groups, then pages, each carrying its embedded databases and sub-pages.
    expect(notion.selection?.browse).toBeTypeOf("function");
    expect(notion.selection?.note).toBe("Only what you shared when connecting. Need more? Reconnect Notion.");
  });

  it("connects through Notion access-only, the client as Basic, no scopes, and is not read-only", () => {
    expect(notion.authKind).toMatchObject({
      kind: "oauth2-access-only",
      authorizationEndpoint: "https://api.notion.com/v1/oauth/authorize",
      tokenEndpoint: "https://api.notion.com/v1/oauth/token",
      scopes: [],
      oauthClient: { from: "config", key: "notion" },
      extraAuthorizeParameters: { owner: "user" },
      tokenEndpointClientAuth: "basic",
      revocationEndpoint: "https://api.notion.com/v1/oauth/revoke",
      apiHosts: ["api.notion.com"],
    });
    expect(oauthFlowOf(notion.authKind)?.tokenEndpointClientAuth).toBe("basic");
    // Nothing declared, so the promise is not made [spec Further Notes, "facts that look like bugs"].
    expect(isReadOnlyGrant(notion.authKind)).toBe(false);
  });

  it("paces one Notion lane and waits an hour, or two passes, between reads [spec §9]", () => {
    expect(notion.budget).toEqual({
      "api.notion.com": { quota: "notion", capacity: 10, refillPerMinute: 150, costPerCall: 1 },
    });
    expect(notion.minReadInterval).toEqual({ floorMs: 3_600_000, passMultiple: 2 });
    // Its first read cannot be cut short, so it rides `refresh-long`.
    expect(notion.longReads).toBe(true);
  });

  it("is configured with a selection that defaults to everything", () => {
    expect(notion.configSchema.parse({})).toEqual({ selection: [] });
  });
});

describe("what a person is told about it", () => {
  it("names the provider, is named by the person, and never says it is vendored", () => {
    const entry = catalogEntryOf(notion, {
      hasOauthClient: (key) => key === "notion",
      publicOrigin: undefined,
    });
    expect(entry).toMatchObject({
      sourceType: NOTION_SOURCE_TYPE,
      displayName: "Notion",
      available: true,
      accountNameless: false,
      readOnly: false,
      repairNote: "Ask the integration maintainer to enable the needed capability in the same Notion integration: Read content for reads, Insert content for page creation/block append, Update content for page/block changes, Markdown edits and trash/restore. These are independent integration capabilities, not OAuth scopes. Reconnect with the same workspace and person and share the target pages, blocks or parents. Capability may remain unknown after sign-in. Expired or revoked access requires this sign-in again; it cannot renew automatically. Sharing a target does not enable Update content.",
    });
    expect(JSON.stringify(entry)).not.toMatch(/airweave|vendor|worker|python/i);
  });
});

describe("providerAccount — the workspace, from the token response [spec §5]", () => {
  /** A session that fails the test if the slot makes any call: the answer is in the token response. */
  const noCalls = {
    http: () => ({
      send: async () => {
        throw new Error("providerAccount made an HTTP call");
      },
    }),
  } as unknown as SourceSession;

  const TOKEN_FIELDS = {
    bot_id: "b0770000-0000-4000-8000-000000000001",
    workspace_id: "3c1e0000-0000-4000-8000-00000000a1b2",
    workspace_name: "Invented Workspace",
    workspace_icon: null,
    owner: { type: "user", user: { object: "user", id: "0a0e0000-0000-4000-8000-0000000000ad" } },
    duplicated_template_id: null,
  };

  it("answers the workspace, the user who granted it, and the workspace's name", async () => {
    await expect(notion.providerAccount(noCalls, TOKEN_FIELDS)).resolves.toEqual({
      account: "3c1e0000-0000-4000-8000-00000000a1b2",
      credentialOwner: "0a0e0000-0000-4000-8000-0000000000ad",
      accountName: "Invented Workspace",
    });
  });

  it("answers no name — not an empty string — for a workspace with none", async () => {
    for (const workspace_name of ["", "  ", null, undefined]) {
      await expect(
        notion.providerAccount(noCalls, { ...TOKEN_FIELDS, workspace_name }),
        JSON.stringify(workspace_name),
      ).resolves.toMatchObject({ accountName: null });
    }
  });

  it("fails closed with no workspace id, and makes no call", async () => {
    for (const fields of [undefined, {}, { ...TOKEN_FIELDS, workspace_id: "" }, { ...TOKEN_FIELDS, workspace_id: 42 }]) {
      await expect(notion.providerAccount(noCalls, fields), JSON.stringify(fields)).rejects.toBeInstanceOf(
        NotionAccountUnidentifiable,
      );
    }
    expect(notion.errorClassifier(new NotionAccountUnidentifiable("workspace_id"))).toMatchObject({ kind: "fatal" });
  });

  it("fails closed when the grant names no user who made it", async () => {
    // A bot-owned (workspace) grant has no user: the reconnect guard would have nothing to compare.
    for (const owner of [undefined, { type: "workspace", workspace: true }, { type: "user", user: { id: "" } }]) {
      await expect(notion.providerAccount(noCalls, { ...TOKEN_FIELDS, owner }), JSON.stringify(owner)).rejects.toBeInstanceOf(
        NotionAccountUnidentifiable,
      );
    }
  });
});

describe("the classifier", () => {
  it("passes a worker's named outcome through, and names an oversized response", () => {
    const throttled = { kind: "throttled", reason: "Notion said 429", retryAfterMs: 5_000 } as const;
    expect(notion.errorClassifier(new SourceReadAborted(throttled))).toEqual(throttled);
    expect(notion.errorClassifier(new ResponseTooLarge(MAX_RESPONSE_BYTES))).toMatchObject({ kind: "unretrievable" });
  });
});
