import { applicationScopeCopy } from "../screens/application-rights.js";
import { useRef } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createRoute } from "@tanstack/react-router";
import { OAUTH_BASE_PATH, oauthConsentDetailsSchema, oauthConsentDecisionResponseSchema } from "@moat8/contract";
import { isApiFailure } from "../api/api-failure.js";
import { get, mutate } from "../api/request.js";
import { copy } from "../copy.js";
import styles from "../screens/screens.module.css";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { PageHeader } from "../ui/PageHeader.js";
import { Skeleton } from "../ui/Skeleton.js";
import { StepUpFirst, useStepUpFirst } from "../screens/step-up-first.js";
import { useStepUp } from "../session/step-up.js";
import { authenticatedRoute } from "./authenticated.js";

export const authorizeRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/authorize/$uid",
  component: AuthorizeScreen,
});

function AuthorizeScreen() {
  const { uid } = authorizeRoute.useParams();
  // A different pending request must start with its own decision state.
  return <Consent key={uid} uid={uid} />;
}

function Consent({ uid }: { readonly uid: string }) {
  const stepUp = useStepUp();
  const { needed } = useStepUpFirst();
  const path = `${OAUTH_BASE_PATH}/interactions/${encodeURIComponent(uid)}`;
  const details = useQuery({
    queryKey: ["oauth", "consent", uid],
    queryFn: ({ signal }) => get({ path: `${path}/details`, schema: oauthConsentDetailsSchema, signal }),
    gcTime: 0,
  });
  const decision = useMutation({
    mutationFn: (approve: boolean) => mutate({ method: "POST", path: `${path}/decision`, schema: oauthConsentDecisionResponseSchema, body: { approve } }),
  });
  const sending = useRef(false);

  async function decide(approve: boolean) {
    if (sending.current) return;
    sending.current = true;
    try {
      const result = await decision.mutateAsync(approve);
      globalThis.location.assign(result.redirect_to);
    } catch (error) {
      if (stepUp.offer(error, "oauth-consent")) decision.reset();
      sending.current = false;
    }
  }

  const busy = decision.isPending || decision.isSuccess;
  const failure = decision.error ?? details.error;
  const refused = isApiFailure(failure) && failure.status < 500;
  const elsewhere = details.data?.connected_elsewhere ?? null;
  const sentence = refused ? copy.oauthConsent.unavailable : undefined;
  return <>
    <PageHeader title={copy.oauthConsent.title} />
    {details.isError || refused ? <ScreenFailure error={failure} sentence={sentence} onRetry={() => void details.refetch()} /> : details.data === undefined ? <Skeleton rows={3} /> : <Panel aria-busy={busy}>
      <h2 className={styles.sectionTitle}>{details.data.application.name}</h2>
      <p className={styles.sectionLine}>{copy.oauthConsent.requested}</p>
      <ul>
        {details.data.scopes.map(scope => <li key={scope} className={styles.sectionLine}>{applicationScopeCopy[scope]}</li>)}
      </ul>
      <p className={styles.sectionLine}>{copy.oauthConsent.vault(details.data.vault.name)}</p>
      <p className={styles.sectionLine}>{copy.oauthConsent.wholeVault}</p>
      {details.data.scopes.includes("sources:execute") ? <p className={styles.sectionLine}>{copy.oauthConsent.sourceChanges}</p> : null}
      {elsewhere ? <p className={styles.sectionLine} role="alert">{copy.oauthConsent.connectedElsewhere(elsewhere.vault_name)}</p> : null}
      {needed ? <StepUpFirst intent="oauth-consent" line={copy.oauthConsent.confirmIdentity} /> : <>
      <div className={styles.sectionActions}>
        <Button tone="secondary" disabled={busy} onClick={() => void decide(false)}>{copy.oauthConsent.deny}</Button>
        <Button tone="primary" disabled={busy || elsewhere !== null} onClick={() => void decide(true)}>{copy.oauthConsent.approve}</Button>
      </div>
      {busy ? <p className={styles.sectionFacts} role="status">{copy.oauthConsent.pending}</p> : null}
      {decision.isError ? <InlineFailure error={decision.error} /> : null}
      </>}
    </Panel>}
  </>;
}
