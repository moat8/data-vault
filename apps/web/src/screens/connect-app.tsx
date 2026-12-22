import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import type { MintSetupCodeRequestWire } from "@moat8/contract";
import { copy } from "../copy.js";
import { connectAppCopy } from "./connect-app-copy.js";
import { FAST_POLL_MS } from "../dashboard/poll.js";
import { accountQueryOptions, connectionsQueryOptions, devicesQueryOptions } from "../dashboard/queries.js";
import { relativeTime } from "../format/intl.js";
import { Panel } from "../ui/Card.js";
import { CopyButton } from "../ui/CopyButton.js";
import { ScreenFailure } from "../ui/Failure.js";
import { PageHeader } from "../ui/PageHeader.js";
import { Skeleton } from "../ui/Skeleton.js";
import { desktopLinkFor } from "./client-install.js";
import { ScopeChoice, useSetupCodeMint } from "./setup-code.js";
import { StepUpFirst, useStepUpFirst } from "./step-up-first.js";
import styles from "./screens.module.css";

/**
 * **`/connect` — the page the desktop app opens**.
 *
 * One choice and one button. *Connect* mints the code and hands it straight to the app by its link;
 * the page then says to finish in the app, offers the link again for when the browser's question was
 * dismissed, keeps the code below as the last resort, and says *Connected* once the computer shows up
 * in the Vault. Everything else — the install tabs, show-once warnings, `/start`'s steps — belongs to
 * people who came from the dashboard, not from the app.
 *
 * *Connect* waits for the devices read: the computers there were when it was pressed are what an
 * arrival is measured against, and a snapshot taken before the read answered would count every old
 * computer as new.
 *
 * The name is the one the app reported (`?name=`). A sign-in drops the query [`step-up-resume.ts`],
 * so the default stands in, and the field stays editable.
 */
export function ConnectAppScreen() {
  const search = useSearch({ strict: false }) as { readonly name?: string | undefined; readonly platform?: string | undefined };
  const wording = connectAppCopy(search.platform);
  const mint = useSetupCodeMint();
  const first = useStepUpFirst();
  const account = useQuery({ ...accountQueryOptions(), staleTime: Number.POSITIVE_INFINITY });
  // Read once, like `ScopeChoice` does: *Connected* only needs to know whether there is a source to go on to.
  const connections = useQuery({ ...connectionsQueryOptions(), refetchInterval: false });
  // The computers there were when *Connect* was pressed: one outside this set is the one that arrived.
  const [before, setBefore] = useState<ReadonlySet<string> | null>(null);
  // Polled only while a code is out and nobody has used it; a mint that failed leaves nothing to wait for.
  const devices = useQuery({
    ...devicesQueryOptions(),
    refetchInterval: (query) =>
      mint.minted !== null && !arrived(query.state.data?.devices, before) ? FAST_POLL_MS : false,
  });
  const computers = devices.data?.devices;
  const link = mint.minted === null ? null : desktopLinkFor(mint.minted.code);

  // Straight into the app once the code exists. A browser may refuse a launch this long after the click;
  // the page's own *Open it again* is a fresh click, so that is the recovery.
  useEffect(() => {
    if (link !== null) globalThis.location.assign(link);
  }, [link]);

  function connect(request: MintSetupCodeRequestWire, existing: readonly { readonly id: string }[]) {
    setBefore(new Set(existing.map((device) => device.id)));
    mint.create(request);
  }

  // Who is signed in, always; what to do, only while there is still something to do on this page.
  const email = account.data?.email;
  const signedIn = email === undefined ? null : copy.connectApp.signedInAs(email);
  const instruction = mint.minted === null ? copy.connectApp.lede : null;
  const header = (
    <PageHeader title={wording.title} lede={[signedIn, instruction].filter((part) => part !== null).join(". ")} />
  );

  if (mint.minted !== null && link !== null && arrived(computers, before)) {
    const noSource = connections.data?.connections.length === 0;
    return (
      <>
        {header}
        <Panel role="status">
          <h2 className={styles.sectionTitle}>{copy.connectApp.connectedTitle}</h2>
          <p className={styles.sectionLine}>
            {noSource ? wording.connectedNoSourceLine : wording.connectedLine}
          </p>
          <div className={styles.sectionActions}>
            {/* A Vault with nothing connected is not done: the computer has nothing to collect yet. */}
            {noSource ? (
              <Link to="/sources/new" className={styles.primaryAction}>
                {copy.connectApp.toNewSource}
              </Link>
            ) : (
              <Link to="/" className="link">
                {copy.connectApp.toSources}
              </Link>
            )}
          </div>
        </Panel>
      </>
    );
  }

  if (mint.minted !== null && link !== null) {
    return (
      <>
        {header}
        <Panel role="status">
          <h2 className={styles.sectionTitle}>{copy.connectApp.openingTitle}</h2>
          <p className={styles.sectionLine}>{copy.connectApp.openingLine}</p>
          <div className={styles.sectionActions}>
            <a className={styles.primaryAction} href={link}>
              {copy.connectApp.openAgain}
            </a>
          </div>
        </Panel>
        <Panel>
          <p className={styles.sectionLine}>{copy.connectApp.pasteLine}</p>
          <p className={styles.code}>{mint.minted.code}</p>
          <div className={styles.sectionActions}>
            <CopyButton value={mint.minted.code} label={copy.deviceNew.copyCode} />
          </div>
          <p className={styles.sectionFacts}>{copy.deviceNew.codeExpires(relativeTime(mint.minted.expires_at))}</p>
        </Panel>
      </>
    );
  }

  return (
    <>
      {header}
      {first.needed ? (
        <StepUpFirst intent="mint-setup-code" />
      ) : computers !== undefined ? (
        <ScopeChoice
          pending={mint.pending}
          failure={mint.failure}
          onCreate={(request) => connect(request, computers)}
          initialName={search.name ?? wording.defaultName}
          createLabel={copy.connectApp.connect}
        />
      ) : devices.isError ? (
        <ScreenFailure error={devices.error} onRetry={() => void devices.refetch()} />
      ) : (
        <Panel>
          <Skeleton rows={2} />
        </Panel>
      )}
    </>
  );
}

/** Never true without a snapshot: with nothing to compare against, every computer would look new. */
function arrived(
  devices: readonly { readonly id: string; readonly revoked_at: string | null }[] | undefined,
  before: ReadonlySet<string> | null,
): boolean {
  return before !== null && (devices ?? []).some((device) => device.revoked_at === null && !before.has(device.id));
}
