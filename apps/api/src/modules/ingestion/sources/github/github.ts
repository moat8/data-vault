import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
import { GitHubConfigSchema } from "./config.js";

export const GITHUB: ExperimentalSourceRow = {
  sourceType: "github", runtimeSigned: true, deferredFiles: true, configSchema: GitHubConfigSchema,
  display: {
    name: "GitHub", blurb: "One GitHub repository's files, with optional merged pull requests. Experimental; no live account verification.",
    install: {
      heading: "Create a fine-grained personal access token", lede: "Choose one GitHub.com repository to read. Large repositories may exceed a full read's time limit.",
      app_url: "https://github.com/settings/personal-access-tokens/new",
      steps: [
        { text: "Open **GitHub token settings** and sign in. Complete **Confirm access** if GitHub asks.", link: "GitHub token settings", warning: null, note: null, copyable: null },
        { text: "Enter a **Token name**, choose the repository's **Resource owner** and set an **Expiration** date.", link: null, warning: null, note: { text: "An organization may restrict these tokens or require approval. If its repository is unavailable, check membership and token policy with an organization owner.", copyable: null }, copyable: null },
        { text: "Under **Repository access**, choose **Only select repositories**, then **Select repositories** and select the repository you will enter in Moat8.", link: null, warning: null, note: null, copyable: null },
        { text: "Choose **Add permissions** and add **Contents** with **Read-only** access. GitHub adds **Metadata: Read-only** automatically. To read merged pull requests, also add **Pull requests** with **Read-only** access.", link: null, warning: null, note: null, copyable: null },
        { text: "Choose **Generate token** and copy the token. If organization approval is required, wait until it is approved before connecting a private repository.", link: null, warning: null, note: null, copyable: null },
        { text: "Paste the token below and enter **Repo name** as owner/repository, for example acme/demo. Enable **Sync pull requests** only if you granted its read permission, then choose **Connect**.", link: null, warning: null, note: null, copyable: null },
      ],
      missing_grants_repair: "Edit the token's repository access and read permissions, then reconnect with the same GitHub user.",
      credential_label: "Fine-grained personal access token", credential_hint: "From Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token.",
      read_only_note: "This Source only reads. The permissions of an opaque pasted token cannot be attested.",
    },
  },
  authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: ["api.github.com"] }, cadence: "6h",
  budget: { "api.github.com": { quota: "github", capacity: 5, refillPerMinute: 60, maxInFlight: 1, costPerCall: 1 } },
  table: { kinds: ["repository", "directory", "codefile", "pullrequest", "prcomment"], permalinkField: "web_url", safeText: true,
    bodyFields: { repository: "description", pullrequest: "body", prcomment: "body" }, fieldMedia: { diff_hunk: "plain" } },
  providerAccount: async (session) => {
    const reply = await session.http().send({ method: "GET", url: "https://api.github.com/user" });
    const user = reply.json<{ id?: unknown; login?: unknown }>();
    if (typeof user.id !== "number" || !Number.isSafeInteger(user.id) || user.id <= 0) throw new Error("GitHub returned no numeric user identity");
    return { account: String(user.id), credentialOwner: null, accountName: typeof user.login === "string" ? user.login : null };
  },
};
