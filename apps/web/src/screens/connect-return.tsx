import { useEffect, useState } from "react";
import { Link, Navigate, useRouter, useSearch } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { connectReturnSearchSchema, type ConnectOutcome } from "@moat8/contract";
import { copy } from "../copy.js";
import { useShownVault } from "../api/vault-context.js";
import { catalogQueryOptions } from "../dashboard/queries.js";
import { useSwitchVault, useVaults } from "../dashboard/vaults.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import styles from "./screens.module.css";

/**
 * **What the person is told when they come back from the provider**.
 *
 * `GET /api/oauth/callback` redirects to `/sources/<id>?connect=ok`, `…?connect=failed&reason=<code>`,
 * or — when there was no usable `state`, so there is no Connection to name — `/?connect=failed…`.
 * Both landings mount this, which is why it is a component and not two copies of a sentence.
 *
 * ## It is read once, and then taken out of the address
 *
 * The outcome is captured on the **first render** and the query string is cleared with
 * `replace: true`. Two things follow, and both are the point:
 *
 * - **A reload does not repeat it.** *That source is connected* is a statement about a moment, not a
 *   property of the screen; an address that keeps saying it turns a bookmark into a lie.
 * - **Back does not walk into it either**, because the entry is replaced rather than pushed.
 *
 * The banner itself lives in component state, so clearing the address does not clear the sentence.
 *
 * ## The branch is total, and the sixth reason is not the last one
 *
 * `copy.connectReturn.failure` is a `Record` over the contract's own union, so a seventh member is a
 * compile error rather than a blank banner. A reason **this build has never heard of** does not even
 * reach it: `connectReturnSearchSchema` catches it to `undefined` (an old link, a hand-edited URL, a
 * newer server), and the banner says the smaller true thing — *something happened, and it did not
 * work* — rather than guessing which of seven it was.
 *
 * ## `different_account` names one account, and there is no second one
 *
 * The return carries a reason and nothing else, deliberately: putting the address a
 * failed authorization landed on into a query string would publish, on the SPA's own URL, which
 * mailbox somebody has. So the sentence names the **expected** account, which the caller reads off
 * the Connection it is already showing — and `/` passes `null`, because a refusal that never found a
 * Connection has none to read.
 *
 * ## `provider_error` names the Source, when there is one to name
 *
 * The sentence used to say *"Google could not finish this"* for every Source. The caller passes the Connection's `source_type`, and the name comes from the catalog — not
 * the Connection's own name, which for Fathom is a label the person typed. `/` passes `null` and gets
 * the sentence that names nobody.
 */
export function ConnectReturnBanner({
  expectedAccount,
  sourceType,
}: {
  readonly expectedAccount: string | null;
  readonly sourceType: string | null;
}) {
  const router = useRouter();
  // `strict: false` because this one component is mounted from two routes. Both validate with the
  // same schema (`routes/placeholders.tsx`), and it is applied again here rather than trusted:
  // parsing costs nothing and makes this component's own input a checked one.
  const search = useSearch({ strict: false });

  const [outcome] = useState(() => connectReturnSearchSchema.parse(search));
  const [dismissed, setDismissed] = useState(false);

  // Asked only on a failed return that has a Source to name: an ordinary visit costs no request.
  const namesASource = sourceType !== null && outcome.connect === "failed";
  const catalog = useQuery({ ...catalogQueryOptions(), enabled: namesASource });
  const sourceName = catalog.data?.sources.find((source) => source.source_type === sourceType)?.display_name ?? null;

  useEffect(() => {
    if (outcome.connect === undefined) return;
    // `href` with the bare pathname, which is the same move `session/step-up.tsx` makes: a runtime
    // string rather than a typed route literal, and the whole of what it does is drop the search.
    void router.navigate({ href: router.state.location.pathname, replace: true });
    // Once. The value was taken on the first render and the address is not read again.
  }, []);

  // ⚠ The simplest fix for a name that pops in late: hold the whole banner off screen until the
  // read it needs has settled, rather than showing a sentence that quietly changes under it.
  if (outcome.connect === undefined || dismissed) return null;
  if (namesASource && catalog.data === undefined && !catalog.isError) return null;

  const sentence =
    outcome.connect === "ok"
      ? copy.connectReturn.ok
      : outcome.reason === undefined
        ? copy.connectReturn.failureUnknown
        : copy.connectReturn.failure(outcome.reason, expectedAccount, sourceName);

  return (
    // `role="status"` rather than `role="alert"`: this appeared because the person came back from a
    // trip they took on purpose, so it is worth announcing and not worth interrupting for. It is
    // also not a toast — the one thing a person must not miss is what happened to their own data.
    <Panel role="status">
      <p className={styles.sectionLine}>{sentence}</p>
      <div className={styles.sectionActions}>
        <Button tone="secondary" size="sm" onClick={() => setDismissed(true)}>
          {copy.connectReturn.dismiss}
        </Button>
      </div>
    </Panel>
  );
}

/**
 * **A connect return that landed while the tab shows another Vault**.
 *
 * The Connection stays in the Vault the flow was started in; this says so and offers to open that
 * Vault on the same address. A Vault this Account does not list sends the person to Sources.
 */
export function ConnectedInAnotherVault({ vaultId, connect }: { readonly vaultId: string; readonly connect: ConnectOutcome }) {
  const vaults = useVaults();
  const shown = useShownVault();
  const switchVault = useSwitchVault();
  if (vaults.isError) return <ScreenFailure error={vaults.error} onRetry={() => void vaults.refetch()} />;
  if (vaults.data === undefined) return null;
  const target = vaults.data.vaults.find((vault) => vault.id === vaultId);
  if (target === undefined) return <Navigate to="/" replace />;
  const current = vaults.data.vaults.find((vault) => vault.id === shown)?.name ?? "";

  return (
    <Panel role="status">
      <p className={styles.sectionLine}>
        {(connect === "ok" ? copy.vaults.connectedIn : copy.vaults.failedIn)(target.name, current)}
      </p>
      <div className={styles.sectionActions}>
        <Button tone="secondary" size="sm" disabled={switchVault.isPending} onClick={() => switchVault.mutate({ vaultId, stay: true })}>
          {copy.vaults.open(target.name)}
        </Button>
      </div>
      {switchVault.isError && <InlineFailure error={switchVault.error} />}
    </Panel>
  );
}
