import type { SourceInstallGuideWire } from "@moat8/contract";

/**
 * **Two lines, and that is the whole guide**. A Fireflies key already exists behind one page, so the guide says where it is and
 * what a plan's daily allowance means for how fast a Vault fills — the one sentence that can make the
 * screen pointless if it is learned later.
 *
 * Served rather than typed into `apps/web`: `apps/web/test/copy.test.ts` bans words these sentences
 * must say, because they quote labels on somebody else's screen.
 */
export const FIREFLIES_INSTALL: SourceInstallGuideWire = {
  heading: "Get your API key",
  lede:
    "Every Fireflies plan has an API key. Your meetings are copied about once an hour. A Pro account with " +
    "around a thousand meetings or more can fall behind, because Fireflies limits Pro to a daily number of requests.",
  app_url: "https://app.fireflies.ai/integrations/custom/fireflies",
  steps: [
    {
      text: "Open **Integrations**, choose **Fireflies API** and copy the key.",
      link: "Fireflies API",
      warning: null,
      note: null,
      copyable: null,
    },
  ],
  /**
   * Unreachable — an `apiKey` Source declares no scopes, so a refusal at the probe is `token_rejected`,
   * never `token_missing_scopes` — and simply true, as tl;dv's is.
   */
  missing_grants_repair:
    "A Fireflies key carries no permissions to grant. If Fireflies refuses it, make a new key and add Fireflies again.",
  credential_label: "API key",
  credential_hint: "From Integrations → Fireflies API, or Settings → Developer settings.",
  /** The contract's own repair for the pessimistic `read_only: false` every `apiKey` Source is served. */
  read_only_note: "Only reads. Nothing in Fireflies is changed.",
};
