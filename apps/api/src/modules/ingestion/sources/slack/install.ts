import type { SourceInstallGuideWire } from "@moat8/contract";

/**
 * **The Slack app a person creates for themselves, and the words they read while doing it**.
 *
 * There is no Moat8 OAuth client here, no bot in anybody's workspace and no admin in the ordinary
 * case. The person creates **their own** Slack app from the manifest below, installs it into their
 * own workspace, and pastes the user token it issues — so the app holds *their* permissions and
 * reads exactly as far as *they* can already read.
 *
 * ## ⚠ One list, two readers, one home — and the home is this file
 *
 * The seven scopes feed:
 *
 * 1. the **manifest the person pastes** into the app they created ({@link SLACK_MANIFEST_TO_PASTE}),
 *    serialized from the manifest rather than typed;
 * 2. the **connect-time pre-check** ({@link missingSlackScopes}), which is what turns *this
 *    Connection quietly reads nothing for months* into *four clicks, right now*.
 *
 * The pre-check decides a refusal, which is why the list may not also live in the SPA: a copy over
 * there would be a second author for a fact this side enforces.
 *
 * ## Why the words are here and not in `apps/web/src/copy.ts`
 *
 * `apps/web/test/copy.test.ts` bans *workspace*, *token*, *scope* and *credential* outright, along
 * with every digit — and these sentences cannot avoid them, because they quote **buttons and labels
 * a person is looking at on Slack's own screens**. A step that renamed *Install to Workspace* to
 * obey our house style would be a step that does not match what the person is reading. Adding a Source stays zero edits to `apps/web`.
 */

/**
 * ⚠⚠ **The manifest, checked in, verbatim**.
 *
 * - **Seven user scopes and no bot scopes at all, and no `features.bot_user`.** That is the app's
 *   defining property — a bot token authenticates perfectly and then reaches almost nothing, because
 *   it sees only the channels the *app* was invited to, while a user token reaches every public
 *   conversation plus the private ones its owner is in. It is also why the prefilled link carries
 *   none of them: see {@link SLACK_PREFILLED_APP_URL}.
 * - **No `redirect_urls`.** A departure from the prototype's *research* and not from its code: the
 *   live failure was the button, and the shipped app carried none. The gain is that **one manifest
 *   serves every environment**. the app a person installs is bound to no host, so it is not
 *   silently tied to whichever Flavor their Vault happened to be on that day.
 * - **`token_rotation_enabled. a rotating install issues `xoxe-` tokens with
 *   an expiry, and this Source writes `credentials.expires_at` `NULL` and builds nothing around
 *   renewal (`isRenewable({kind. Turning rotation on would hand
 *   the runtime a credential it deliberately has no machinery for.
 * - **`socket_mode_enabled: false`, `org_deploy_enabled: false`.** No events, no org-wide install.
 *   Both would be capability we do not use, appearing on somebody's review screen.
 *
 * ⚠ **Two absences that are decisions.** `users:read.email` — no address is rendered anywhere, and it
 * is the one line on that consent screen that reads as harvesting. `team:read` — and this absence is
 * **load-bearing**: without it `team.info` is not callable at all *(measured: it answers
 * `missing_scope`, needed `team:read`)*, so **the workspace's plan is unreadable to us**, which is
 * exactly why coverage is stated as a date and never a diagnosis. Also absent: every
 * `im:*`/`mpim:*` DM scope, `search:read`, and every write scope of any kind.
 */
export const SLACK_APP_MANIFEST = {
  display_information: {
    name: "Moat8 Data Vault",
    description: "Reads this workspace's channel history into your own Moat8 Data Vault.",
    background_color: "#1f1f1f",
  },
  oauth_config: {
    scopes: {
      user: [
        "channels:read",
        "channels:history",
        "groups:read",
        "groups:history",
        "users:read",
        "usergroups:read",
        "files:read",
      ],
    },
  },
  settings: {
    org_deploy_enabled: false,
    socket_mode_enabled: false,
    token_rotation_enabled: false,
  },
} as const;

export type SlackUserScope = (typeof SLACK_APP_MANIFEST)["oauth_config"]["scopes"]["user"][number];

/**
 * The seven, as the pre-check reads them. Derived, so it cannot drift. Why each one is needed. `files:read` included, although v1 ingests no file bytes.
 */
export const SLACK_USER_SCOPES: readonly SlackUserScope[] = SLACK_APP_MANIFEST.oauth_config.scopes.user;

/**
 * ⚠⚠ **The manifest the prefilled link carries: the same app, minus `oauth_config`**.
 *
 * Slack's create-from-manifest wizard offers only **Create and Install** whenever the manifest declares
 * scopes (observed 2026-08-28 – 09-10; before that it also offered a plain Create). That button is a
 * bot install: it sends `scope=`, never `user_scope=`, so an app with only user scopes fails with
 * *"No scopes requested"* — every time, and it invites a retry that creates another app. With no
 * `oauth_config` the wizard offers only **Create**, and the scopes arrive afterwards through the app's
 * own App Manifest page ({@link SLACK_MANIFEST_TO_PASTE}).
 */
const SLACK_BARE_MANIFEST = {
  display_information: SLACK_APP_MANIFEST.display_information,
  settings: SLACK_APP_MANIFEST.settings,
} as const;

/**
 * **The prefilled-app link**.
 *
 * ⚠ `encodeURIComponent` leaves `'` bare, and the manifest's description contains one
 * (*"this workspace's"*). The link is emitted into an HTML attribute, so the apostrophe is
 * post-escaped to `%27` — the prototype's own finding, kept because the alternative is a link that
 * breaks on one Source's punctuation and on nothing else.
 */
export const SLACK_PREFILLED_APP_URL = `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(
  JSON.stringify(SLACK_BARE_MANIFEST),
).replaceAll("'", "%27")}`;

/** The full manifest, as the person pastes it into App Manifest. Pretty-printed, because it is shown. */
export const SLACK_MANIFEST_TO_PASTE = JSON.stringify(SLACK_APP_MANIFEST, null, 2);

/**
 * **Six steps, in the words on Slack's buttons**.
 *
 * No step warns about *Create and Install* any more: the link's manifest has no scopes, so the wizard
 * does not offer it. The lede states no step count, because Slack reworks this wizard without notice.
 * The first-install prompts and workspace-specific install label were checked in the setup walkthrough.
 * It was noise for the ordinary case.
 */
const SLACK_INSTALL_STEPS: SourceInstallGuideWire["steps"] = [
  {
    text: "Open the Moat8 app in Slack and sign in if needed. Pick your workspace and press **Next**.",
    link: "Open the Moat8 app in Slack",
    warning: null,
    note: null,
    copyable: null,
  },
  { text: "Press **Create**. If Slack says the app cannot do anything yet, press **Create Anyway**. You will add its permissions in App Manifest below.", link: null, warning: null, note: null, copyable: null },
  {
    text: "In the success window, choose **Go to App Settings** to open **Moat8 Data Vault**.",
    link: null,
    warning: null,
    note: null,
    copyable: null,
  },
  {
    text:
      "In the app's sidebar, open **App Manifest** and select **Manifest JSON**. Replace everything there with the text below and press " +
      "**Save Changes**.",
    link: null,
    warning: null,
    note: null,
    copyable: SLACK_MANIFEST_TO_PASTE,
  },
  {
    text: "In the same sidebar, open **Install App**. Dismiss the introduction with **Got It** if it appears. Choose **Install to <workspace name>** (for example, Install to Test), then **Allow**.",
    link: null,
    warning: null,
    note: null,
    copyable: null,
  },
  {
    text: "Copy the **User OAuth Token** (it starts with xoxp-) and paste it below.",
    link: null,
    warning: null,
    note: null,
    copyable: null,
  },
];

/**
 * **The whole guide, as the connect screen renders it**.
 *
 * The form side carries a one-line hint per field and nothing else. The free plan and the file layout came out on 2026-09-10. the 30-day
 * horizon is below the free plan's 90-day curtain anyway.
 */
export const SLACK_INSTALL: SourceInstallGuideWire = {
  heading: "Create the app in your workspace",
  lede:
    "Slack doesn't let us create the app for you, so it lives in your workspace and you can " +
    "remove it any time.",
  app_url: SLACK_PREFILLED_APP_URL,
  steps: SLACK_INSTALL_STEPS,
  missing_grants_repair:
    "In your Slack app, open **App Manifest**, paste the manifest from the steps above again and press " +
    "**Save Changes**. Then reinstall it from **Install App** and paste the token here again.",
  credential_label: "User OAuth Token",
  credential_hint: "From Install App in your Slack app. Starts with xoxp-.",
  // No name field: the Connection is named after the workspace, which `auth.test` answers at connect
  // time (`slack.ts`'s `providerAccount`). The name is deliberately not the account identity — any
  // admin can rename a workspace, and a false mismatch on this Source costs a full thread backfill.
  // The catalog card's line. The connect form does not repeat it.
  read_only_note: "Only reads. Nothing in Slack is changed.",
};

/**
 * ⚠⚠ **The connect-time scope pre-check: superset, never equality**.
 *
 * The granted scopes ride the `auth.test` response on `X-OAuth-Scopes`, comma-separated, in grant
 * order — the same one call the probe already makes, so this costs nothing. Three properties, each
 * measured or argued:
 *
 * 1. **Superset.** A live token's header carried `identify` and `chat:write` beyond the seven —
 *    `identify` is granted whether asked for or not, and a person may have added a scope of their
 *    own. Equality would refuse a perfectly good install.
 * 2. **All seven are required, `files:read` included.** It is required at connect time although
 *    nothing reads a file byte in v1, because the whole reason for asking for it is *the app must
 *    not need reinstalling later* — and a pre-check that let it slide would deliver exactly the
 *    reinstall it exists to prevent.
 * 3. **This is what makes an older install fail loudly.** A missing `usergroups:read` costs the
 *    entire Connection: the directory sweep answers `missing_scope` and throws before the first
 *    census entry, so it reads **nothing, for ever**, recovering only on a reinstall. Discovering
 *    that at first traversal is a silent permanent coverage downgrade; discovering it here is a
 *    refusal on the connect screen with the missing permission named.
 *
 * `missing_scope` is defensible as `forbidden` at
 * read time *precisely because* the install was verified here.
 *
 * Empty or absent header → every scope is missing, which is the honest answer: nothing said this
 * token was granted anything.
 */
export function missingSlackScopes(grantedScopesHeader: string | undefined): readonly SlackUserScope[] {
  const granted = new Set(observedSlackScopes(grantedScopesHeader) ?? []);
  return SLACK_USER_SCOPES.filter((scope) => !granted.has(scope));
}

export function observedSlackScopes(header: string | undefined): readonly string[] | undefined {
  return header?.split(",").map(scope => scope.trim()).filter(scope => scope.length > 0);
}

/**
 * ⚠ **Thrown when the install is short of a permission** — before a Connection or a credential
 * exists, and before anything is written.
 *
 * `errors.ts` classifies it `forbidden`, which `ConnectService` turns into
 * `409 token_missing_scopes` with **this message as `details.missing`**: the Source's own sentence
 * about what is missing, because the names belong to Slack and a route that knew them would be the
 * runtime learning what one provider is.
 *
 * It is deliberately *not* `credentialStale`: the credential is genuine and re-copying it is the
 * worst available advice. The two mistakes have different repairs, and this one's repair is four
 * clicks in a console the person already has open.
 */
export class SlackInstallMissingScopes extends Error {
  readonly missing: readonly SlackUserScope[];

  constructor(missing: readonly SlackUserScope[]) {
    super(missing.join(", "));
    this.name = "SlackInstallMissingScopes";
    this.missing = missing;
  }
}
