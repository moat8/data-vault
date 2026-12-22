import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
import { BitbucketConfigSchema } from "./config.js";
const uuid = (value: unknown): string => {
  if (typeof value !== "string" || !/^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i.test(value)) throw new Error("Bitbucket returned no canonical UUID");
  return value.toLowerCase();
};
export const BITBUCKET: ExperimentalSourceRow = {
  sourceType: "bitbucket", runtimeSigned: true, deferredFiles: true, configSchema: BitbucketConfigSchema,
  display: { name: "Bitbucket", blurb: "Files from readable Bitbucket Cloud repositories. Experimental; no live account verification.",
    install: { heading: "Create your own OAuth consumer", lede: "Use a confidential consumer with Account and Repository read access. Provider PKCE enforcement and distribution policy compatibility remain unverified.", app_url: "https://bitbucket.org/account/settings/",
      steps: [{ text: "Create an OAuth consumer with the redirect URL below, account and repository permissions; paste the key and secret. Enter the required workspace slug.", link: null, warning: null, note: null, copyable: null }],
      missing_grants_repair: "Check Account and Repository permissions and workspace access, then reconnect as the same Bitbucket user.", credential_label: "OAuth consumer key and secret", credential_hint: "From Bitbucket workspace settings → OAuth consumers.", read_only_note: "This Source reads only. OAuth consumer permissions cannot be narrowed or attested from an authorize URL." } },
  authKind: { kind: "oauth2-refresh", authorizationEndpoint: "https://bitbucket.org/site/oauth2/authorize", tokenEndpoint: "https://bitbucket.org/site/oauth2/access_token", tokenEndpointClientAuth: "basic", scopes: ["account", "repository"], oauthClient: { from: "connection" }, apiHosts: ["api.bitbucket.org"], permissionsUrl: "https://bitbucket.org/account/settings/app-authorizations/" },
  budget: { "api.bitbucket.org": { quota: "bitbucket", capacity: 2, refillPerMinute: 10, maxInFlight: 1, costPerCall: 1, subject: "credentialOwner" } }, cadence: "6h",
  table: { kinds: ["workspace", "repository", "directory", "codefile"], permalinkField: "web_url", safeText: true, bodyFields: { repository: "description" } },
  providerAccount: async (session, _tokenFields, config) => {
    const selected = BitbucketConfigSchema.parse(config);
    const user = (await session.http().send({ method: "GET", url: "https://api.bitbucket.org/2.0/user" })).json<{ uuid?: unknown; display_name?: unknown }>();
    const owner = uuid(user.uuid);
    const workspace = (await session.http().send({ method: "GET", url: `https://api.bitbucket.org/2.0/workspaces/${encodeURIComponent(selected.workspace)}` })).json<{ uuid?: unknown; name?: unknown; slug?: unknown }>();
    if (workspace.slug !== selected.workspace) throw new Error("Bitbucket returned a different workspace");
    return { account: `${uuid(workspace.uuid)}:${owner}`, credentialOwner: owner, accountName: typeof workspace.name === "string" ? workspace.name : selected.workspace };
  },
};
