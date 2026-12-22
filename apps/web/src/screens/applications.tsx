import { applicationScopeCopy } from "./application-rights.js";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DashboardApplicationWire } from "@moat8/contract";
import { copy } from "../copy.js";
import { appsQueryOptions, useRevokeApplication } from "../dashboard/queries.js";
import { calendarDate } from "../format/intl.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { ConfirmDialog } from "../ui/Dialog.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { Skeleton } from "../ui/Skeleton.js";
import styles from "./screens.module.css";

export function Applications() {
  const apps = useQuery(appsQueryOptions());
  const revoke = useRevokeApplication();
  const [confirming, setConfirming] = useState<DashboardApplicationWire | null>(null);
  return (
    <section aria-labelledby="applications-title">
      <Panel>
        <h2 id="applications-title" className={styles.sectionTitle}>{copy.applications.title}</h2>
        {apps.isError ? <ScreenFailure error={apps.error} onRetry={() => void apps.refetch()} /> : null}
        {apps.data === undefined ? (apps.isError ? null : <Skeleton rows={2} />) : apps.data.apps.length === 0 ? (
          <p className={styles.rowMeta}>{copy.applications.empty}</p>
        ) : (
          <ul className={styles.rows}>
            {apps.data.apps.map(app => (
              <li key={app.client_id} className={styles.row}>
                <div className={styles.rowMain}>
                  <p className={styles.rowName}>{app.name}</p>
                  <p className={styles.rowMeta}>{copy.applications.connected(calendarDate(app.created_at))}</p>
                  {app.scopes.map(scope => <p className={styles.rowMeta} key={scope}>
                    {applicationScopeCopy[scope]}
                  </p>)}
                  {revoke.isError && revoke.variables === app.client_id ? <InlineFailure error={revoke.error} /> : null}
                </div>
                <div className={styles.rowActions}>
                  <Button tone="danger" size="sm" disabled={revoke.isPending} onClick={() => setConfirming(app)}>
                    {revoke.isPending && revoke.variables === app.client_id ? copy.applications.pending : copy.applications.disconnect}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={copy.applications.disconnectConfirm.title(confirming?.name ?? "")}
        description={copy.applications.disconnectConfirm.description}
        cancelLabel={copy.applications.disconnectConfirm.cancel}
        confirmLabel={copy.applications.disconnect}
        confirmTone="danger"
        onConfirm={() => {
          if (confirming) revoke.mutate(confirming.client_id);
        }}
      />
    </section>
  );
}
