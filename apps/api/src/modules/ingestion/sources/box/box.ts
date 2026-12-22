import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

export const BOX: ExperimentalSourceRow = {
  sourceType: "box", runtimeSigned: true, deferredFiles: true, cadence: "6h",
  display: { name: "Box", blurb: "Your Box folders, files, comments and collaborations.", install: {
    heading: "Register your own Box OAuth app", lede: "Connect through a Box app you register yourself.", app_url: "https://app.box.com/developers/console",
    steps: [
      { text: "Create a Platform App with user authentication (OAuth 2.0) in the developer console.", link: "Box developer console", warning: null, note: null, copyable: null },
      { text: "Set its redirect URI to the one shown below and enable read access to files and folders.", link: null, warning: null, note: null, copyable: "root_readonly" },
      { text: "Enter the client ID and client secret below.", link: null, warning: null, note: null, copyable: null },
    ],
    missing_grants_repair: "Grant the application's read permission again, then reconnect.", credential_label: "Client secret", credential_hint: "From your Box app's configuration.", read_only_note: "Reads your account's content. Nothing in Box is changed.",
  } },
  authKind: { kind: "oauth2-refresh", oauthClient: { from: "connection" }, authorizationEndpoint: "https://account.box.com/api/oauth2/authorize", tokenEndpoint: "https://api.box.com/oauth2/token", scopes: ["root_readonly"], apiHosts: ["api.box.com"], permissionsUrl: "https://app.box.com/account" },
  budget: { "api.box.com": { quota: "box", capacity: 5, refillPerMinute: 60, costPerCall: 1, maxInFlight: 1 } },
  table: { identity: "box", safeText: true, kinds: ["user", "folder", "file", "comment", "collaboration"], permalinkField: "web_url", bodyCandidates: { folder: [{ field: "description", media: "plain" }], file: [{ field: "description", media: "plain" }], comment: [{ field: "message", media: "plain" }] } },
  providerAccount: async (session) => {
    const response = await session.http().send({ method: "GET", url: "https://api.box.com/2.0/users/me", headers: { Accept: "application/json" } });
    const me = response.json<{ id?: unknown; name?: unknown; login?: unknown }>();
    if (typeof me.id !== "string" || !/^[1-9]\d{0,63}$/.test(me.id)) throw new Error("Box returned no bounded user identity");
    const name = [me.name, me.login].find((value): value is string => typeof value === "string" && value.trim() !== "" && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value));
    return { account: me.id, credentialOwner: null, accountName: name?.trim() ?? null };
  },
};
