import { useBillingEnabled } from "../billing/enabled.js";
import { quotaSelectionQueryOptions } from "../dashboard/quota-selection.js";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import type { DashboardConnectionWire } from "@moat8/contract";
import { copy } from "../copy.js";
import { archiveStateLine, connectionLabel, coverageLine, fileCountLine, readLineFor, readLineSentence, readingBar, stateTone } from "../dashboard/connection-line.js";
import { relativeTime } from "../format/intl.js";
import { shouldSayNotUpdating } from "../dashboard/poll.js";
import { repairNoteOf, repairOf } from "../dashboard/catalog.js";
import { catalogQueryOptions, connectionsQueryOptions, devicesQueryOptions } from "../dashboard/queries.js";
import { setupState } from "../dashboard/setup.js";
import { Badge } from "../ui/Badge.js";
import { Card, CardGrid } from "../ui/Card.js";
import { QuietNotice, ScreenFailure } from "../ui/Failure.js";
import { sourceIconFor } from "../ui/icons.js";
import { PageHeader } from "../ui/PageHeader.js";
import { ProgressBar } from "../ui/ProgressBar.js";
import { Skeleton } from "../ui/Skeleton.js";
import { cx } from "../ui/cx.js";
import { ConnectReturnBanner } from "./connect-return.js";
import { VaultLine } from "./vault-line.js";
import styles from "./screens.module.css";

/**
 * **`/` — the whole screen is one call**.
 *
 * `GET /api/dashboard/connections` answers the Vault line and the cards together, because they are one
 * consistent statement about one moment and two calls can disagree about it. The ranking behind the
 * line is the **server's**; this screen renders `vault.line`'s variant and re-derives
 * nothing.
 *
 * ## The three placements, on this screen
 *
 * There is no write here. **The first load failing** renders the
 * screen's error state with one retry. **The background poll failing renders nothing** — the cards
 * keep showing what they last showed, and only after several consecutive failures does one quiet
 * line appear. That silence is deliberate: the person did not ask for the poll, and what it failed
 * to fetch was at most one interval newer than what is already on screen.
 *
 * ## `Reconnect` goes to the Source's own page, and only where there is a repair on it
 *
 *  It was held back while the screen
 * behind it could not repair anything — **an affordance a person cannot act on is a defect** — and
 * pointing it at `/sources/:id` was rejected then because that moved the dead end one screen along.
 * The dead end is gone now: that page
 * carries the repair for both connect paths — the sign-in for a Source added by signing in, a key
 * field for one added by pasting a key. So the card's button is a **link to that page**, and the
 * repair itself lives in exactly one place.
 *
 * It is drawn only for a Source whose catalog row has a connect path, because a Source with none
 * has no repair on that page either. That is the one reason this screen reads the catalog.
 *
 * Still rejected: a **disabled** `Reconnect` button. A disabled control claims the ability exists
 * and is momentarily unavailable, which is a worse lie than silence.
 *
 * ## Cards are quiet, and the way in is the name
 *
 * `Card` is deliberately **not** `interactive` here. A hover lift says *this whole thing is
 * clickable*. only the Source's name is. Rejected: a stretched whole-card link, which reads better with a mouse and makes
 * the card's accessible name the entire card.
 */
export function SourcesScreen() {
  const billingEnabled = useBillingEnabled();
  const connections = useQuery(connectionsQueryOptions());
  const data = connections.data;
  const devices = useQuery({ ...devicesQueryOptions(), refetchInterval: false });
  const needsComputer = data !== undefined && devices.data !== undefined &&
    setupState({ connections: data.connections, devices: devices.data.devices }) === "needs-a-computer";
  const quota = useQuery({...quotaSelectionQueryOptions(), enabled: billingEnabled && (data?.plan.over_limit === true || data?.connections.some((connection) => connection.tariff_paused) === true)});
  // Only for the card's `Reconnect` — which Sources have a repair on their own page. This screen's
  // data is the Connections call, the catalog feeds one shortcut, and the Source's name still links
  // to the page where the repair is (which says so, with a retry, if it cannot read the catalog either).
  const catalog = useQuery(catalogQueryOptions());
  const served = catalog.data?.sources ?? [];

  // Re-evaluated on every render, which for this query means on every poll: a failed one updates
  // `errorUpdatedAt` and a successful one updates `dataUpdatedAt`, so the line appears and vanishes
  // with the thing it describes and needs no timer of its own.
  const quiet = shouldSayNotUpdating({
    hasData: data !== undefined,
    dataUpdatedAt: connections.dataUpdatedAt,
    errorUpdatedAt: connections.errorUpdatedAt,
    intervalMs: data === undefined ? false : data.vault.poll_interval_seconds * 1_000,
    now: Date.now(),
  });

  return (
    <>
      <PageHeader
        title={copy.sources.title}
        lede={copy.sources.lede}
        /**
         * **Offered from the header only once there is something on the screen.** The empty state
         * below carries its own invitation, and rendering both would put two links with the same
         * accessible name on one screen — `copy.sources.add` is written for *the header of a screen
         * that already has sources on it*, and this is what makes that comment true. Gone, too, while
         * the plan is over its limit: the notice under it holds the ways out, and another source is
         * not one of them.
         */
        action={
          data && data.connections.length > 0 && !(billingEnabled && data.plan.over_limit) ? (
            <Link to="/sources/new" className={styles.headerAction}>
              {copy.sources.add}
            </Link>
          ) : undefined
        }
      />

      {/*
 * Both screens the callback can land on say what happened, once, and then clear it from the
 *           address. `/` is where a refusal with no Connection to name arrives — which is
 *           why the expected account and the Source are `null` here: there is no Connection to read
 *           either from.
 */}
      <ConnectReturnBanner expectedAccount={null} sourceType={null} />

      {/* Over the limit, both ways out beside the count; the billing bar above every screen leads to Pro too. */}
      {data ? <VaultLine line={data.vault.line} plan={data.plan} needsComputer={needsComputer} /> : null}

      {quiet ? <QuietNotice>{copy.sources.notUpdating}</QuietNotice> : null}

      {/* Only when there is nothing to show. With data on screen, a failed refetch is silent. */}
      {data === undefined && connections.isError ? (
        <ScreenFailure error={connections.error} onRetry={() => void connections.refetch()} />
      ) : null}

      {data ? (
        data.connections.length === 0 ? (
          <EmptyState />
        ) : (
          <CardGrid>
            {data.connections.map((connection) => (
              <ConnectionCard
                key={connection.id}
                connection={connection}
                updatesPaused={quota.data?.state === "required"}
                canBeRepaired={repairOf(connection.source_type, served) !== null}
                repairNote={repairNoteOf(connection.source_type, served)}
              />
            ))}
          </CardGrid>
        )
      ) : connections.isError ? null : (
        <CardGridSkeleton />
      )}
    </>
  );
}

/** Card-shaped, while the first read of `GET /api/dashboard/connections` is in flight. */
function CardGridSkeleton() {
  return (
    <CardGrid>
      {[0, 1, 2].map((key) => (
        <Card key={key}>
          <Skeleton height="152px" />
        </Card>
      ))}
    </CardGrid>
  );
}

/**
 * Three words, one derived line, one facts line.
 *
 * The icon is a single generic glyph for every `source_type`. The catalog and its display
 * metadata are pass 2's. A missing icon degrades visually and never functionally, which is what this
 * is. Rejected: initials in the tile, which reads as a brand mark that is not one; and rendering
 * `source_type`, which is a slug and is never a word on screen.
 */
export function ConnectionCard({
  connection,
  canBeRepaired,
  repairNote,
  selection,
  updatesPaused = false,
}: {
  readonly connection: DashboardConnectionWire;
  /** Whether its Source has a connect path, and so a repair on its own page — see the header. */
  readonly canBeRepaired: boolean;
  /**
   * The Source's served sentence for what *reconnect needed* costs while it lasts, or `null`
   *  — the plugin's words, drawn under that line and nowhere else.
   */
  readonly repairNote: string | null;
  readonly selection?: {readonly checked: boolean; readonly disabled: boolean; readonly onChange: (checked: boolean) => void};
  readonly updatesPaused?: boolean;
}) {
  const paused = updatesPaused || connection.tariff_paused;
  const Icon = sourceIconFor(connection.source_type);
  const line = readLineFor(connection);
  const coverage = coverageLine(connection);
  const archive = archiveStateLine(connection.archive_status);

  return (
    <Card data-selected={selection?.checked} data-selectable={selection ? true : undefined}>
      <div className={styles.cardTop}>
        <span className={styles.iconTile} aria-hidden="true">
          <Icon className={styles.icon} />
        </span>
        <div className={cx(styles.cardHeadings, selection && styles.cardSelectableHeadings)}>
          {/* The id is carried in the link and never rendered. */}
          {selection ? <span className={styles.cardName}>{connection.source_name}</span> : <Link to="/sources/$sourceId" params={{ sourceId: connection.id }} className={styles.cardName}>
            {connection.source_name}
          </Link>}
          {/* Absent when the Source names no account. Nothing takes its place — an empty line would
              be a trinket where a fact belongs. */}
          {connection.account_label === null ? null : (
            <p className={cx(styles.cardAccount, styles.truncate)}>{connection.account_label}</p>
          )}
        </div>
        {selection ? null : <Badge tone={stateTone(connection.state, paused)}>{copy.sources.stateWord(connection.state, paused)}</Badge>}
      </div>

      {!selection ? <>
        {/*
 * The failed sentence names the Connection the same way the card does: two Connections of
 *             one type are the same two words otherwise, and this is the one place the account has to
 *             fold into a single line to say so.
 */}
        {connection.tariff_paused ? <p className={styles.cardLine}><strong>{copy.quotaSelection.paused}</strong> {copy.quotaSelection.kept}</p> : <p className={styles.cardLine}>{readLineSentence(line, connectionLabel(connection.source_name, connection.account_label))}</p>}
        {connection.state === "needs_reconnect" && repairNote !== null ? (
          <p className={styles.cardLine}>{repairNote}</p>
        ) : null}
        {line.kind === "reading" && !connection.tariff_paused ? <ReadingProgress line={line} /> : null}
        {/* Below the read line and above the facts, because it is a fact about the archive rather than
            about the read — and **it appears once**, here, where a person is looking at what this
            source holds. It is not coloured and carries no badge: the archive is exactly as long as it
            is, nothing is broken, and a warning tone would be the verdict the sentence refuses. */}
        {coverage === null ? null : <p className={styles.cardCoverage}>{coverage}</p>}
        {archive === null ? null : <p className={styles.cardCoverage}>{archive}</p>}
      </> : null}
      <p className={styles.cardFacts}>{fileCountLine(connection.file_count)}</p>
      {!selection && connection.state === "needs_reconnect" && canBeRepaired && !connection.tariff_paused ? (
        <div className={styles.cardActions}>
          <Link to="/sources/$sourceId" params={{ sourceId: connection.id }} className={styles.primaryAction}>
            {copy.sourceDetail.reconnect}
          </Link>
        </div>
      ) : null}
      {selection ? (
        <label className={styles.cardSelector}>
          <input type="checkbox" aria-label={copy.quotaSelection.keep(connection.source_name, connection.account_label)}
            checked={selection.checked} disabled={selection.disabled} onChange={(event) => selection.onChange(event.target.checked)} />
        </label>
      ) : null}
    </Card>
  );
}

/**
 * **The bar and the recency clause, shown only while a read is in flight**.
 *
 * Both come from a record the server publishes only while a count is moving and gates on two
 * independent facts, so there is nothing to decide here: `line.kind === "reading"` already means
 * *a read is covering this Connection and its numbers are current*.
 *
 * The recency clause is **not a verdict**. v1 ships the moved-at instant and no stall judgement,
 * because a fixed threshold fires on a legitimate budget pause — so nothing here is coloured, and
 * nothing says late.
 */
function ReadingProgress({ line }: { readonly line: Extract<ReturnType<typeof readLineFor>, { kind: "reading" }> }) {
  return (
    <>
      <div className={styles.cardProgress}>
        <ProgressBar fraction={readingBar(line).fraction} label={copy.sources.title} />
      </div>
      <p className={styles.cardMoved}>{copy.sources.readingMoved(relativeTime(line.movedAt))}</p>
    </>
  );
}

/**
 * **The real screen, empty**  — the Vault line above has already
 * said that no computer is collecting, and this is the one door out of that.
 *
 * ⚠ **It used to be two invitations. and the change is the owner's. `/start` is
 * those same two steps in the same order, on a screen that knows which one is next — so what this
 * carries now is one action rather than two of equal weight and an order a person has to infer.
 * What did **not** change is the half of §2.3 that was load-bearing: this is still the Sources
 * screen with real emptiness on it, nothing is a modal, and `/start` is a place you can leave.
 *
 * The header's own *Add a source* stays hidden while this is on screen, which is what keeps the one
 * action one.
 */
function EmptyState() {
  return (
    <div className={styles.empty}>
      <h2 className={styles.emptyTitle}>{copy.sources.empty.title}</h2>
      <p className={styles.emptyLine}>{copy.sources.empty.lede}</p>
      <Link to="/start" className={styles.primaryAction}>
        {copy.sources.empty.action}
      </Link>
    </div>
  );
}
