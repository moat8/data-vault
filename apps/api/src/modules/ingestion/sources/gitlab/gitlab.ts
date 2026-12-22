import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
import { GitLabConfigSchema } from "./config.js";
export const GITLAB: ExperimentalSourceRow = {
  sourceType: "gitlab", runtimeSigned: true, deferredFiles: true, configSchema: GitLabConfigSchema,
  display: { name: "GitLab", blurb: "GitLab.com membership projects or one chosen project, files, issues and merge requests. Experimental; no live account verification.",
    install: { heading: "Register your own GitLab application", lede: "GitLab.com only. GitLab Self-Managed and Dedicated are not supported. Leave Project id blank to read projects you are a member of, within the full-read time and quota limits.", app_url: "https://gitlab.com/-/user_settings/applications",
      steps: [
        { text: "Open **GitLab Applications** and sign in. You can also find this page through your avatar → **Edit profile** → **Access** → **Applications**.", link: "GitLab Applications", warning: null, note: null, copyable: null },
        { text: "Choose **Add new application**. Enter a **Name**, paste the redirect URL shown below into **Redirect URI** and leave **Confidential** checked.", link: null, warning: null, note: null, copyable: null },
        { text: "Select only **read_api** and **read_user** under **Scopes**, then choose **Save application**.", link: null, warning: null, note: null, copyable: null },
        { text: "Copy **Application ID** into **Client ID** below. Use the copy button beside **Secret** to paste it into **Client secret**. Copy the secret before leaving GitLab's page.", link: null, warning: null, note: null, copyable: null },
        { text: "To read one project, open it in GitLab and use the top **Actions** menu → **Copy project ID**. Paste that number into **Project id** below, or leave it blank to read membership projects.", link: null, warning: null, note: null, copyable: null },
        { text: "Choose **Continue** below, review the access requested by your GitLab app and authorize it with the GitLab.com account you want to read.", link: null, warning: null, note: null, copyable: null },
      ],
      missing_grants_repair: "Grant read_api and read_user, then reconnect as the same GitLab user.", credential_label: "Application ID and secret", credential_hint: "From your GitLab.com application.", read_only_note: "Reads files and project records. LFS targets and self-hosted GitLab are outside this Source." } },
  authKind: { kind: "oauth2-refresh", authorizationEndpoint: "https://gitlab.com/oauth/authorize", tokenEndpoint: "https://gitlab.com/oauth/token", scopes: ["read_api", "read_user"], oauthClient: { from: "connection" }, apiHosts: ["gitlab.com"], permissionsUrl: "https://gitlab.com/-/user_settings/applications" },
  budget: { "gitlab.com": { quota: "gitlab", capacity: 5, refillPerMinute: 60, maxInFlight: 1, costPerCall: 1 } }, cadence: "6h",
  table: { kinds: ["user", "project", "directory", "codefile", "issue", "mergerequest"], permalinkField: "web_url", safeText: true, bodyFields: { user: "bio", project: "description", issue: "description", mergerequest: "description" } },
  providerAccount: async (session) => {
    const reply = await session.http().send({ method: "GET", url: "https://gitlab.com/api/v4/user" });
    const user = reply.json<{ id?: unknown; username?: unknown }>();
    if (typeof user.id !== "number" || !Number.isSafeInteger(user.id) || user.id <= 0) throw new Error("GitLab returned no numeric user identity");
    return { account: String(user.id), credentialOwner: null, accountName: typeof user.username === "string" ? user.username : null };
  },
};
