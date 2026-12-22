import type { AuthKind } from "../../auth-kind.js";
import type { DisplayDeclaration } from "../../source-plugin.js";

/**
 * **Zoom**.
 *
 * The person's own OAuth app, Basic client auth at the token endpoint like Airtable's, and the
 * **user-level** scopes below — RnD's hint asks for the `:admin` variants, which would force an admin
 * install; dropped. BYOC stays. Only the two
 * scopes the native reader uses are asked for, `user:read:user` and
 * `cloud_recording:read:list_user_recordings`: the Privacy Policy promises the minimum permissions for
 * what the Service does. The experimental row's other three (`meeting:read:list_meetings`,
 * `meeting:read:past_meeting`, `meeting:read:list_past_participants`) are no longer requested. A live
 * Connection keeps working: the grant is checked only at connect, against what that connect requested,
 * and a grant wider than the request passes; a reconnect asks for the two.
 *
 * **Hosts, measured live on 2026-11-10** [research 2026-11-10-zoom-api.md §10]: the API is
 * `api.zoom.us`; a recording file's `download_url` is on `zoom.us` and answers `302` to a signed
 * `ssrweb.zoom.us` URL that accepts the same Bearer header.
 * ponytail: exact hosts only — an account whose `download_url` sits on a cluster (`usNNweb.zoom.us`)
 * or vanity domain gets `unretrievable` per meeting: skipped, no file, asked again every read; a
 * `*.zoom.us` allowlist in the transport is the upgrade if one shows up.
 */
export const ZOOM_SOURCE_TYPE = "zoom";
export const ZOOM_API_HOST = "api.zoom.us";
export const ZOOM_DOWNLOAD_HOSTS: readonly string[] = ["zoom.us", "ssrweb.zoom.us"];

export const ZOOM = {
  sourceType: ZOOM_SOURCE_TYPE,
  display: {
    name: "Zoom",
    blurb: "Your Zoom cloud recordings, saved as text files — one file per recorded meeting, with its transcript.",
    // Facts from the prototype's `connect-hints.js`
    // `byocHint`, with its scopes replaced by the user-level ones above — dropping RnD's `:admin`
    // variants is this ticket's own correction, not a copy of the prototype's list.
    install: {
      heading: "Register your own Zoom app",
      lede: "Zoom connects through a General App you build yourself, not one of ours.",
      app_url: "https://marketplace.zoom.us/user/build",
      steps: [
        {
          text: "Open the Zoom App Marketplace. If you are not signed in, click Sign In and sign in with the Zoom account that owns your recordings. Then return here and open this link again.",
          link: "Zoom App Marketplace",
          warning: null,
          note: null,
          copyable: null,
        },
        {
          text: "On Created apps, click the + button next to Developer, then Build app. Select General app and click Create. In Basic information, select User-managed.",
          link: null,
          warning: null,
          note: null,
          copyable: null,
        },
        { text: "In Basic information, under OAuth information, paste the Redirect URL shown below into OAuth redirect URL. Check that it also appears in OAuth allow lists.", link: null, warning: null, note: null, copyable: null },
        {
          text: "Open Scopes and click Add scopes. Find and select each scope below using Search scope, then click Done. Choose the user-level versions, without :admin.",
          link: null,
          warning: null,
          note: null,
          copyable:
            "user:read:user cloud_recording:read:list_user_recordings",
        },
        {
          text: "In Basic information, under App credentials, use the Development credentials. Copy Client ID and Client secret into the fields on this Moat8 page, then click Continue.",
          link: null,
          warning: null,
          note: { text: "An unpublished General App needs no review — it works only in your own account.", copyable: null },
          copyable: null,
        },
        {
          text: "In Zoom's settings, under Recording, turn on Cloud recording and Create audio transcript.",
          link: null,
          warning: null,
          note: { text: "Only meetings recorded to the cloud are saved; without the audio transcript a file has no text.", copyable: null },
          copyable: null,
        },
      ],
      missing_grants_repair: "Add the missing scope on the app's Scopes tab, then connect again.",
      credential_label: "Client Secret",
      credential_hint: "From Basic information, under App credentials (Development).",
      read_only_note: "Only reads. Nothing in Zoom is changed.",
    },
  },
  authKind: {
    kind: "oauth2-refresh",
    authorizationEndpoint: "https://zoom.us/oauth/authorize",
    tokenEndpoint: "https://zoom.us/oauth/token",
    // User-level, not RnD's `:admin` variants — an admin install is not what BYOC promises.
    scopes: [
      "user:read:user",
      "cloud_recording:read:list_user_recordings",
    ],
    oauthClient: { from: "connection" },
    tokenEndpointClientAuth: "basic",
    // The Marketplace page where a General App the person built is managed.
    permissionsUrl: "https://marketplace.zoom.us/user/build",
    apiHosts: [ZOOM_API_HOST, ...ZOOM_DOWNLOAD_HOSTS],
  },
} satisfies { sourceType: string; display: DisplayDeclaration; authKind: AuthKind };
