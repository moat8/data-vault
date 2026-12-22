import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AdmissionWire, SourceAdmissionWordsWire } from "@moat8/contract";
import { copy } from "../copy.js";
import { discardedLine, migratedLine } from "../dashboard/catalog.js";
import { admissionsQueryOptions, useLeaveGroup } from "../dashboard/queries.js";
import { calendarDate, relativeTime } from "../format/intl.js";
import { Badge, type BadgeTone } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { ConfirmDialog } from "../ui/Dialog.js";
import { InlineFailure } from "../ui/Failure.js";
import { Skeleton } from "../ui/Skeleton.js";
import styles from "./screens.module.css";

/**
 * **The group list: every group the bot has heard from, and what Moat8 does with it**.
 *
 * Drawn by the Source's page, under the pairing panel, only when the catalog serves this Source's
 * `admissions` words. One per-group control, *Leave*, confirmed first and offered only
 * where the server says `can_leave`. Every sentence is the server's —
 * each group's reason and action as the route resolved them, the discarded and migrated lines from the
 * served templates, the served footnote — so the web client never names the provider. What is the page's own is
 * the frame: a generic word for each state, and the line of times.
 *
 * - **In the server's order**, which already puts what needs the Owner first; nothing is sorted here.
 * - **One id** reaches the page, the group's row id: rows are keyed by it, and *Leave* names the group by it.
 * - **A failed leave** is said at the row whose button was pressed; nothing changed.
 * - The footnote is always drawn — with no group yet, it is the whole of what there is to say.
 */
export function GroupList({ sourceId, words }: { readonly sourceId: string; readonly words: SourceAdmissionWordsWire }) {
  const list = useQuery(admissionsQueryOptions(sourceId));
  const leave = useLeaveGroup(sourceId);
  const [confirming, setConfirming] = useState<AdmissionWire | null>(null);
  const [failure, setFailure] = useState<{ readonly groupId: string; readonly error: unknown } | null>(null);

  async function leaveGroup(group: AdmissionWire) {
    setFailure(null);
    try {
      await leave.mutateAsync(group.id);
    } catch (error) {
      setFailure({ groupId: group.id, error });
    }
  }

  if (list.isError) {
    return (
      <Panel>
        <InlineFailure error={list.error} />
      </Panel>
    );
  }
  if (list.data === undefined) {
    return (
      <Panel>
        <Skeleton rows={3} />
      </Panel>
    );
  }
  const groups = list.data.admissions;

  return (
    <Panel>
      {groups.length === 0 ? null : (
        <ul className={styles.rows}>
          {groups.map((group) => (
            <GroupRow
              key={group.id}
              group={group}
              words={words}
              failure={failure?.groupId === group.id ? failure.error : null}
              onLeave={group.can_leave ? () => setConfirming(group) : null}
              leaving={leave.isPending}
            />
          ))}
        </ul>
      )}
      <p className={styles.sectionFacts}>{words.footnote}</p>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={copy.sourceDetail.groupLeave.title(confirming?.title ?? "")}
        description={copy.sourceDetail.groupLeave.description}
        cancelLabel={copy.sourceDetail.groupLeave.cancel}
        confirmLabel={copy.sourceDetail.groupLeave.confirm}
        confirmTone="danger"
        onConfirm={() => {
          if (confirming) void leaveGroup(confirming);
        }}
      />
    </Panel>
  );
}

function GroupRow({
  group,
  words,
  failure,
  onLeave,
  leaving,
}: {
  readonly group: AdmissionWire;
  readonly words: SourceAdmissionWordsWire;
  readonly failure: unknown;
  /** `null` where the server offers no *Leave*: the bot is already out. */
  readonly onLeave: (() => void) | null;
  readonly leaving: boolean;
}) {
  const lastMessage = group.last_message_at === null ? null : relativeTime(group.last_message_at);
  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        <p className={styles.rowName}>{group.title}</p>
        <p className={styles.rowMeta}>{group.reason}</p>
        {group.action === null ? null : <p className={styles.rowAsk}>{group.action}</p>}
        <p className={styles.rowMeta}>{copy.sourceDetail.groupFacts(calendarDate(group.since), lastMessage)}</p>
        {group.discarded_before === null ? null : (
          <p className={styles.rowMeta}>{discardedLine(words, calendarDate(group.discarded_before))}</p>
        )}
        {group.migrated_at === null ? null : (
          <p className={styles.rowMeta}>{migratedLine(words, calendarDate(group.migrated_at))}</p>
        )}
        {failure === null ? null : <InlineFailure error={failure} />}
      </div>
      <div className={styles.rowActions}>
        <Badge tone={toneOf(group)}>{copy.sourceDetail.groupState[group.state]}</Badge>
        {onLeave === null ? null : (
          <Button tone="secondary" size="sm" disabled={leaving} onClick={onLeave}>
            {copy.sourceDetail.groupLeave.button}
          </Button>
        )}
      </div>
    </li>
  );
}

/** Collected is the good news; what waits on the Owner — a pending group, a leave to finish — is the warning. */
function toneOf(group: AdmissionWire): BadgeTone {
  if (group.state === "pending" || group.action !== null) return "warning";
  return group.state === "collecting" ? "success" : "info";
}
