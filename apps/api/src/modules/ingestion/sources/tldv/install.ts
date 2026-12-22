import type { SourceInstallGuideWire } from "@moat8/contract";

/**
 * **Two lines, and that is the whole guide**.
 *
 * Slack's guide is seven steps because a person has to *create an app*. A tl;dv key already exists
 * behind one link: open **API Keys** in personal settings and press the button. So the guide says
 * where the page is and which plans have one, and stops — there is no manifest to paste, no
 * permission table, no trap box, nothing copyable.
 *
 * ⚠ **Served rather than typed into `apps/web`**, for the reason the contract's own docblock gives:
 * `apps/web/test/copy.test.ts` bans the words these sentences must say, because they quote labels on
 * somebody else's screen. Adding tl;dv is still zero edits to the SPA beside its icon.
 *
 * ## What it deliberately does not say
 *
 * - **Nothing about coverage.** No line saying a colleague's meetings will land in the Vault, and no
 *   line about Free-organizer refusals. The refusal is visible where it happens — the file's own
 *   mark — and a sentence about it on the connect screen would be a warning most people never meet.
 * - **Nothing about the recording media.** `/download` is never called.
 */
export const TLDV_INSTALL: SourceInstallGuideWire = {
  heading: "Get your API key",
  /**
   * The plan sentence is here rather than in a step because it is the one thing that can make the
   * whole screen pointless: a Free account has no API at all, and finding that out after hunting for
   * a page that is not there is the failure this line prevents.
   */
  lede: "tl;dv gives API keys to Pro, Business and Enterprise accounts. Free has none.",
  app_url: "https://tldv.io/app/settings/personal-settings/api-keys",
  steps: [
    {
      text: "Open **API Keys** in your tl;dv personal settings and create a key.",
      link: "API Keys",
      warning: null,
      note: null,
      copyable: null,
    },
  ],
  /**
   * ⚠ **A sentence tl;dv can never show.** The contract requires a string, and `token_missing_scopes`
   * is reachable only from a `forbidden` at the probe — which tl;dv never answers: its `403` is
   * `fatal`, so the connect route says `request_failed` instead. Rather than widen the
   * contract for one Source, the sentence is simply made **true**: a tl;dv key grants nothing to
   * grant, so the only repair is a new key.
   */
  missing_grants_repair:
    "A tl;dv key carries no permissions to grant. If tl;dv refuses it, make a new key and add tl;dv again.",
  credential_label: "API key",
  credential_hint: "From API Keys in your personal settings.",
  /**
   * ⚠ The catalog's derived `read_only` answers **`false`** for tl;dv, as it does for Slack: an
   * `apiKey` AuthKind declares no scopes, and a Source that declared nothing gets the pessimistic
   * boolean. This line is the contract's own documented repair for exactly that case, and it is the
   * honest sentence — every call this Source makes is a `GET`.
   */
  read_only_note: "Only reads. Nothing in tl;dv is changed.",
};
