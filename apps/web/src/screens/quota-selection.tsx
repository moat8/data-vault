import { useEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { copy } from "../copy.js";
import { catalogQueryOptions } from "../dashboard/queries.js";
import { quotaSelectionQueryOptions, useConfirmQuotaSelection } from "../dashboard/quota-selection.js";
import { Button } from "../ui/Button.js";
import { Card, CardGrid, Panel } from "../ui/Card.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { SourceIcon } from "../ui/icons.js";
import styles from "./screens.module.css";
import { PageHeader } from "../ui/PageHeader.js";
import { Skeleton } from "../ui/Skeleton.js";

export function QuotaSelectionScreen() {
  const selection = useQuery(quotaSelectionQueryOptions());
  const catalog = useQuery(catalogQueryOptions());
  const save = useConfirmQuotaSelection();
  const navigate = useNavigate();
  const [selected, setSelected] = useState<string[]>([]);
  const [failure, setFailure] = useState<unknown>(null);
  const [mustRefresh, setMustRefresh] = useState(false);
  const [checking, setChecking] = useState(false);
  const current = selection.data;
  const busy = save.isPending || checking;
  useEffect(() => {
    if (current && current.state !== "required") void navigate({to: "/", replace: true});
    if (current) setSelected((draft) => draft.filter((id) => current.selectable_ids.includes(id)));
  }, [current, navigate]);

  async function refresh() {
    setChecking(true);
    try {
      await selection.refetch({throwOnError: true});
      await catalog.refetch({throwOnError: true});
      setMustRefresh(false);
    } catch (error) {setFailure(error); setMustRefresh(true);}
    finally {setChecking(false);}
  }
  async function confirm() {
    if (!current || current.plan.connection_limit !== selected.length || busy || mustRefresh) return;
    setFailure(null);
    try {await save.mutateAsync({fingerprint: current.fingerprint, selected_ids: selected});}
    catch (error) {
      setFailure(error);
      setMustRefresh(true);
      // Even an unknown write outcome must be read back before another explicit confirmation.
      await refresh();
    }
  }
  const limit = current?.plan.connection_limit;
  const groups = new Map<string, NonNullable<typeof current>["connections"]>();
  for (const connection of current?.connections ?? []) {
    const group = groups.get(connection.vault_id) ?? [];
    group.push(connection);
    groups.set(connection.vault_id, group);
  }
  return <>
    <PageHeader title={copy.quotaSelection.title} />
    <Link to="/">{copy.quotaSelection.back}</Link>
    {selection.isError && !current ? <ScreenFailure error={selection.error} onRetry={() => void refresh()} /> : null}
    {catalog.isError && !catalog.data ? <ScreenFailure error={catalog.error} onRetry={() => void refresh()} /> : null}
    {!current || !catalog.data ? <Skeleton height="160px" /> : current.state === "required" && limit !== null && limit !== undefined ? <>
      <Panel>
        <p>{copy.quotaSelection.direction(copy.billing.plan(current.plan.plan))}</p>
        <p className={styles.selectionAside}>{copy.quotaSelection.once}</p>
        <p className={styles.selectionAside} role="status" aria-live="polite">{copy.quotaSelection.count(selected.length, limit)}</p>
      </Panel>
      {[...groups].map(([vaultId, connections]) => <section key={vaultId}>
        <h2>{copy.vaults.quotaGroup(connections[0]!.vault_name)}</h2>
        <CardGrid>{connections.map((connection) => {
          const name = catalog.data.sources.find((source) => source.source_type === connection.source_type)?.display_name ?? connection.source_type;
          return <Card key={connection.id} data-selected={selected.includes(connection.id)} data-selectable>
            <div className={styles.cardTop}><span className={styles.iconTile} aria-hidden="true"><SourceIcon className={styles.icon} /></span>
              <div className={`${styles.cardHeadings} ${styles.cardSelectableHeadings}`}><span className={styles.cardName}>{name}</span>
                {connection.account_label === null ? null : <p className={`${styles.cardAccount} ${styles.truncate}`}>{connection.account_label}</p>}
              </div></div>
            <label className={styles.cardSelector}><input type="checkbox" aria-label={copy.quotaSelection.keep(name, connection.account_label)} checked={selected.includes(connection.id)}
              disabled={busy || (!selected.includes(connection.id) && selected.length === limit)}
              onChange={(event) => setSelected((draft) => event.target.checked ? [...draft, connection.id] : draft.filter((id) => id !== connection.id))} />
          </label></Card>;
        })}</CardGrid>
      </section>)}
      {mustRefresh ? <ScreenFailure error={failure} sentence={copy.quotaSelection.refreshRequired} onRetry={() => void refresh()} /> : failure ? <InlineFailure error={failure} /> : null}
      <Button tone="primary" onClick={() => void confirm()} disabled={busy || mustRefresh || selected.length !== limit}>
        {busy ? copy.quotaSelection.saving : copy.quotaSelection.confirm}
      </Button>
    </> : null}
  </>;
}
