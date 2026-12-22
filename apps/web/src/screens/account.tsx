import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { copy } from "../copy.js";
import type { DashboardSessionWire } from "@moat8/contract";
import { accountQueryOptions, sessionsQueryOptions, useSetAnalyticsObjection } from "../dashboard/queries.js";
import { calendarDate } from "../format/intl.js";
import { browserAndSystem } from "../format/user-agent.js";
import { useRevokeSession, useTerminateAllSessions } from "../session/sign-out.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { cx } from "../ui/cx.js";
import { Panel } from "../ui/Card.js";
import { ConfirmDialog } from "../ui/Dialog.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { PageHeader } from "../ui/PageHeader.js";
import { Skeleton } from "../ui/Skeleton.js";
import styles from "./screens.module.css";

/**
 * **`/account` — Settings.** The account line, then the signed-in browsers and the way out, then the
 * *Usage analytics* switch.
 *
 * *Signing out does not stop your devices* is said at the shell's account menu, where a person is
 * about to believe otherwise, and is not repeated here.
 */
export function AccountScreen() {
  const account = useQuery(accountQueryOptions());
  const data = account.data;

  return (
    <>
      <PageHeader
        title={copy.account.title}
        lede={data ? copy.account.lede(data.email, calendarDate(data.connected_since)) : undefined}
      />

      {data === undefined && account.isError ? (
        <ScreenFailure error={account.error} onRetry={() => void account.refetch()} />
      ) : null}

      {data ? (
        <div className={styles.sections}>
          <Sessions />
          <UsageAnalytics objectedAt={data.analytics_objected_at} />
        </div>
      ) : account.isError ? null : (
        <Panel>
          <Skeleton rows={3} />
        </Panel>
      )}
    </>
  );
}

/**
 * **The Account's signed-in browsers**, each with its own *Sign out*, and *Sign out everywhere* under
 * them. None of it is step-up gated: a defensive action that stops working in the
 * moment it is needed is not a control.
 *
 * Every sign-out is confirmed. A row's *Sign out* shows on hover or keyboard focus, and always on a
 * touch screen, where there is no hover.
 */
function Sessions() {
  const sessions = useQuery(sessionsQueryOptions());
  const revoke = useRevokeSession();
  const terminateAll = useTerminateAllSessions();
  const [confirming, setConfirming] = useState(false);
  const [confirmingRow, setConfirmingRow] = useState<DashboardSessionWire | null>(null);
  const [failure, setFailure] = useState<{ readonly sessionId: string; readonly error: unknown } | null>(null);

  async function signOut(session: DashboardSessionWire) {
    setFailure(null);
    try {
      await revoke.mutateAsync(session);
    } catch (error) {
      setFailure({ sessionId: session.id, error });
    }
  }

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.account.sessionsTitle}</h2>

      {sessions.isError ? <InlineFailure error={sessions.error} /> : null}
      {sessions.data === undefined ? (
        sessions.isError ? null : <Skeleton rows={2} />
      ) : (
        <ul className={styles.rows}>
          {sessions.data.sessions.map((session) => {
            return (
              <li key={session.id} className={cx(styles.row, styles.hoverRow)}>
                <div className={styles.rowMain}>
                  <p className={styles.rowName}>
                    {sessionName(session)}{" "}
                    {session.current ? <Badge tone="success">{copy.account.thisBrowser}</Badge> : null}
                  </p>
                  <p className={styles.rowMeta}>{copy.account.sessionMeta(session.ip, calendarDate(session.created_at))}</p>
                  {failure?.sessionId === session.id ? <InlineFailure error={failure.error} /> : null}
                </div>
                <div className={styles.rowActions}>
                  <Button tone="secondary" size="sm" disabled={revoke.isPending} onClick={() => setConfirmingRow(session)}>
                    {copy.account.signOut}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className={styles.sectionActions}>
        <Button tone="secondary" disabled={terminateAll.isPending} onClick={() => setConfirming(true)}>
          {copy.account.signOutEverywhere}
        </Button>
      </div>

      <ConfirmDialog
        open={confirmingRow !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmingRow(null);
        }}
        {...(confirmingRow?.current
          ? {
              title: copy.account.signOutThisConfirm.title,
              description: copy.account.signOutThisConfirm.description,
              cancelLabel: copy.account.signOutThisConfirm.cancel,
              confirmLabel: copy.account.signOutThisConfirm.confirm,
            }
          : {
              title: copy.account.signOutOtherConfirm.title(sessionName(confirmingRow)),
              description: copy.account.signOutOtherConfirm.description,
              cancelLabel: copy.account.signOutOtherConfirm.cancel,
              confirmLabel: copy.account.signOutOtherConfirm.confirm,
            })}
        onConfirm={() => {
          if (confirmingRow) void signOut(confirmingRow);
        }}
      />

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={copy.account.signOutEverywhereConfirm.title}
        description={copy.account.signOutEverywhereConfirm.description}
        cancelLabel={copy.account.signOutEverywhereConfirm.cancel}
        confirmLabel={copy.account.signOutEverywhereConfirm.confirm}
        onConfirm={() => terminateAll.mutate()}
      />
    </Panel>
  );
}

/**
 * **The *Usage analytics* switch**: a person's objection to product
 * analytics, made and withdrawn here. Not confirmed and not step-up gated — a privacy control that
 * asks to be sure is one more reason not to use it. Turning it off stops recording from the server's
 * next batch on; deleting what was recorded before is a Help request, and this says so.
 */
function UsageAnalytics({ objectedAt }: { readonly objectedAt: string | null }) {
  const setObjection = useSetAnalyticsObjection();

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.account.analyticsTitle}</h2>
      <p className={styles.sectionLine}>
        {objectedAt === null ? copy.account.analyticsOn : copy.account.analyticsOff(calendarDate(objectedAt))}
      </p>
      <p className={styles.sectionLine}>{copy.account.analyticsDelete}</p>
      {setObjection.isError ? <InlineFailure error={setObjection.error} /> : null}

      <div className={styles.sectionActions}>
        <Button tone="secondary" disabled={setObjection.isPending} onClick={() => setObjection.mutate(objectedAt === null)}>
          {objectedAt === null ? copy.account.analyticsTurnOff : copy.account.analyticsTurnOn}
        </Button>
      </div>
    </Panel>
  );
}

function sessionName(session: DashboardSessionWire | null): string {
  const { browser, system } = browserAndSystem(session?.user_agent ?? null);
  return copy.account.sessionName(browser, system);
}
