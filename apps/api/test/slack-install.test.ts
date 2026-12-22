import { sourceInstallGuideSchema } from "@moat8/contract";
import { describe, expect, it } from "vitest";
import { classifySlackError } from "../src/modules/ingestion/sources/slack/errors.js";
import {
  SLACK_APP_MANIFEST,
  SLACK_INSTALL,
  SLACK_MANIFEST_TO_PASTE,
  SLACK_PREFILLED_APP_URL,
  SLACK_USER_SCOPES,
  SlackInstallMissingScopes,
  missingSlackScopes,
} from "../src/modules/ingestion/sources/slack/install.js";
import { catalogEntryOf } from "../src/modules/ingestion/source-catalog.js";
import { slackSource } from "../src/modules/ingestion/sources/slack/slack.js";

/**
 * **The install: one list, two readers**.
 *
 * The scopes feed the manifest a person pastes and the connect-time pre-check, which decides a
 * refusal. What is asserted here is exactly that they cannot drift — a pre-check demanding a scope
 * the pasted manifest does not ask for would refuse every install, and that is invisible in every
 * other test in this repository.
 *
 * The screen that renders all of this is `apps/web/test/connect-paste.test.tsx`'s.
 */

const served = { hasOauthClient: () => true, publicOrigin: new URL("https://vault.test") };

describe("the manifest a person installs", () => {
  it("asks for seven user scopes and nothing else", () => {
    expect(SLACK_USER_SCOPES).toEqual([
      "channels:read",
      "channels:history",
      "groups:read",
      "groups:history",
      "users:read",
      "usergroups:read",
      "files:read",
    ]);
  });

  it("⚠⚠ declares no bot user and no bot scopes, which is the app's defining property", () => {
    // A bot token authenticates perfectly and then reaches almost nothing — only the channels the
    // *app* was invited to. It is also the cause of the install trap: the bot-install path sends
    // `scope=` and never reads `oauth_config.scopes.user`, so an app whose every scope is a user
    // scope sends zero.
    expect(Object.keys(SLACK_APP_MANIFEST.oauth_config.scopes)).toEqual(["user"]);
    expect(SLACK_APP_MANIFEST).not.toHaveProperty("features");
  });

  it("⚠ asks for neither of the two scopes whose absence is a decision", () => {
    // `users:read.email` renders nowhere and is the line that reads as harvesting. `team:read` is
    // load-bearing in its absence: without it the plan is unreadable, which is why the coverage
    // disclosure states a date and never a diagnosis.
    expect(SLACK_USER_SCOPES).not.toContain("users:read.email");
    expect(SLACK_USER_SCOPES).not.toContain("team:read");
    // No DM scope, no search, no write.
    for (const scope of SLACK_USER_SCOPES) {
      expect(scope.startsWith("im:") || scope.startsWith("mpim:")).toBe(false);
      expect(scope).not.toBe("search:read");
      expect(scope.endsWith(":write")).toBe(false);
    }
  });

  it("⚠ registers no redirect URL, so one manifest serves every environment", () => {
    // The app a person installs is bound to no host — not to the Flavor their Vault happened to be
    // on that day.
    expect(SLACK_APP_MANIFEST.oauth_config).not.toHaveProperty("redirect_urls");
  });

  it("⚠ leaves token rotation off, because nothing is built around renewal", () => {
    // A rotating install issues tokens with an expiry, and this Source writes `expires_at` NULL and
    // has no renewal machinery at all.
    expect(SLACK_APP_MANIFEST.settings.token_rotation_enabled).toBe(false);
    expect(SLACK_APP_MANIFEST.settings.socket_mode_enabled).toBe(false);
    expect(SLACK_APP_MANIFEST.settings.org_deploy_enabled).toBe(false);
  });
});

describe("the prefilled-app link is built from the manifest and never pasted", () => {
  it("⚠⚠ carries the manifest minus `oauth_config`, so Slack offers Create and not Create and Install", () => {
    // Any declared scope makes the wizard offer only *Create and Install*, a bot install that fails
    // for a user-scopes-only app [research-create-and-install.md §2]. The scopes arrive afterwards,
    // through App Manifest.
    const encoded = new URL(SLACK_PREFILLED_APP_URL).searchParams.get("manifest_json");
    const { oauth_config: _scopes, ...bare } = JSON.parse(JSON.stringify(SLACK_APP_MANIFEST)) as Record<string, unknown>;
    expect(JSON.parse(encoded ?? "")).toEqual(bare);
  });

  it("is followed by the full manifest to paste, byte for byte", () => {
    expect(JSON.parse(SLACK_MANIFEST_TO_PASTE)).toEqual(JSON.parse(JSON.stringify(SLACK_APP_MANIFEST)));
  });

  it("⚠ escapes the apostrophe the manifest's own description carries", () => {
    // `encodeURIComponent` leaves `'` bare and the link is emitted into an HTML attribute.
    expect(SLACK_APP_MANIFEST.display_information.description).toContain("'");
    expect(SLACK_PREFILLED_APP_URL).not.toContain("'");
    expect(SLACK_PREFILLED_APP_URL).toContain("%27");
  });
});

describe("⚠⚠ the connect-time pre-check compares superset, never equality", () => {
  it("accepts a grant carrying more than the seven", () => {
    // Measured: a live token's header carried `identify` — granted whether asked for or not — and
    // `chat:write`, which the person had added themselves. Equality would refuse a good install.
    const header = `identify,${SLACK_USER_SCOPES.join(",")},chat:write`;
    expect(missingSlackScopes(header)).toEqual([]);
  });

  it("names what is missing when one is short", () => {
    const header = SLACK_USER_SCOPES.filter((scope) => scope !== "usergroups:read").join(",");
    expect(missingSlackScopes(header)).toEqual(["usergroups:read"]);
  });

  it("⚠ does not let `files:read` slide, although v1 reads no file byte", () => {
    // The whole reason for asking for it is *the app must not need reinstalling later*, and a
    // pre-check that let it slide would deliver exactly the reinstall it exists to prevent.
    const header = SLACK_USER_SCOPES.filter((scope) => scope !== "files:read").join(",");
    expect(missingSlackScopes(header)).toEqual(["files:read"]);
  });

  it("tolerates whitespace and an absent header rather than guessing", () => {
    expect(missingSlackScopes(SLACK_USER_SCOPES.join(", "))).toEqual([]);
    expect(missingSlackScopes(undefined)).toEqual([...SLACK_USER_SCOPES]);
    expect(missingSlackScopes("")).toEqual([...SLACK_USER_SCOPES]);
  });

  it("⚠ is classified `forbidden`, so the route answers `token_missing_scopes` and not `token_rejected`", () => {
    // The two are different mistakes with different repairs. Telling somebody to re-copy a key that
    // was never the problem is the worst available outcome on this screen.
    const outcome = classifySlackError(new SlackInstallMissingScopes(["usergroups:read"]));
    expect(outcome.kind).toBe("forbidden");
    // The route puts this straight into `details.missing`, because the names are Slack's.
    expect(outcome.reason).toContain("usergroups:read");
  });
});

describe("the guide the connect screen renders", () => {
  it("reaches the catalog row in the wire's own shape", () => {
    const entry = catalogEntryOf(slackSource, served);
    expect(entry.connectVia).toBe("pasted_token");
    // Parsed by the contract's own schema, so a guide the SPA could not read is a red test here
    // rather than a blank screen there.
    expect(sourceInstallGuideSchema.parse(entry.install)).toBeTruthy();
  });

  it("⚠ hands over the full manifest on exactly one step, the App Manifest one", () => {
    const pasting = SLACK_INSTALL.steps.filter((step) => step.copyable !== null);
    expect(pasting).toHaveLength(1);
    expect(pasting[0]?.copyable).toBe(SLACK_MANIFEST_TO_PASTE);
    expect(pasting[0]?.text).toContain("App Manifest");
    // Create and opening the app come before it, installing after it: scopes saved before the install
    // asks for them.
    const texts = SLACK_INSTALL.steps.map((step) => step.text);
    const at = SLACK_INSTALL.steps.indexOf(pasting[0]!);
    const create = texts.findIndex((text) => text.includes("**Create Anyway**"));
    expect(create).toBeGreaterThanOrEqual(0);
    expect(create).toBeLessThan(at);
    expect(texts[at - 1]).toContain("**Go to App Settings**");
    expect(texts[at + 1]).toContain("**Install to <workspace name>**");
  });

  it("⚠ marks every label on Slack's screen, and only whole, balanced ones", () => {
    const labels = [
      "Next",
      "Create",
      "Create Anyway",
      "Go to App Settings",
      "Moat8 Data Vault",
      "App Manifest",
      "Manifest JSON",
      "Save Changes",
      "Install App",
      "Got It",
      "Install to <workspace name>",
      "Allow",
      "User OAuth Token",
    ];
    const all = SLACK_INSTALL.steps.map((step) => step.text).join("\n");
    for (const label of labels) expect(all).toContain(`**${label}**`);
    // An odd count of markers would leave a stray `**` on screen.
    for (const text of [...SLACK_INSTALL.steps.map((step) => step.text), SLACK_INSTALL.missing_grants_repair]) {
      expect((text.match(/\*\*/g) ?? []).length % 2).toBe(0);
    }
  });

  it("says where Install App is", () => {
    const install = SLACK_INSTALL.steps.find((step) => step.text.includes("Install App"));
    expect(install?.text).toContain("sidebar");
  });

  it("warns about no button, because the link no longer leads to the failing one", () => {
    expect(SLACK_INSTALL.steps.filter((step) => step.warning !== null)).toEqual([]);
  });

  it("carries no aside on any step", () => {
    expect(SLACK_INSTALL.steps.filter((step) => step.note !== null)).toEqual([]);
  });

  it("puts the prefilled link inside the first step, on words the step actually says", () => {
    const first = SLACK_INSTALL.steps[0]!;
    expect(first.link).not.toBeNull();
    expect(first.text).toContain(first.link!);
    // And nowhere else: one link, one place to press.
    expect(SLACK_INSTALL.steps.slice(1).every((step) => step.link === null)).toBe(true);
  });

  it("⚠ answers the read-only question itself, because the derived boolean cannot", () => {
    // `isReadOnlyGrant` reads the AuthKind's *declared* scopes, and a pasted-token Source declares
    // none there — its grant lives in the install. So the boolean is `false` and the plugin's own
    // sentence is the only honest one on this screen.
    expect(catalogEntryOf(slackSource, served).readOnly).toBe(false);
    expect(SLACK_INSTALL.read_only_note).toContain("Only reads");
  });
});
