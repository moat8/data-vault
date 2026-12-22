import { useEffect, useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreatePairingLinkResponseWire, SourcePairingWordsWire } from "@moat8/contract";
import { copy } from "../copy.js";
import { linkedLine } from "../dashboard/catalog.js";
import { admissionsQueryKey, pairingQueryOptions, useCreatePairingLink, useSetOwnerGate } from "../dashboard/queries.js";
import { calendarDate, countdown } from "../format/intl.js";
import { useStepUp } from "../session/step-up.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { ConfirmDialog } from "../ui/Dialog.js";
import { InlineFailure } from "../ui/Failure.js";
import { QrCode } from "../ui/QrCode.js";
import { Skeleton } from "../ui/Skeleton.js";
import styles from "./screens.module.css";

/**
 * **The pairing panel: link the Owner's own account to the bot, with a one-time link**.
 *
 * Drawn by the Source's page only when the catalog serves this Source's `pairing` words, and every word
 * it shows is one of them — the prompt or *Linked to …*, *Create link* or *Link a different account*,
 * *Add to a group* — so the web client never names the provider and learns no source type.
 *
 * - **Create link is step-up gated**. The step-up is taken when it is
 *   pressed, before a link exists; the person comes back to this page and presses it again — nothing
 *   is replayed.
 * - **The link is a secret that works once**, for fifteen minutes. It lives in this component's state
 *   and nowhere else — never the query cache, never storage — and goes when the page does, when the
 *   countdown ends, or when the account it was for is linked.
 * - **The page polls the pairing read every three seconds while the link is live and the tab is
 *   visible**, and stops when the linked account changes (the link was used) or the link expires.
 *
 * - **The switch, *Collect only groups I'm in***, in the served words, **step-up gated in both
 *   directions**. Turning it **off** first shows the Source's warning in a confirmation, and nothing is
 *   sent until it is confirmed — the server takes no confirmation flag. Turning it **on** requires a
 *   linked account; without one the panel explains how to link it and leaves the switch off. With the
 *   switch off and no account linked, the panel says linking is optional.
 */
const POLL_MS = 3_000;

interface LiveLink extends CreatePairingLinkResponseWire {
  /** When the account was linked as the link was made, so a newer value says the link was used. */
  readonly pairedAtBefore: string | null;
}

export function PairingPanel({
  sourceId,
  words,
  paused = false,
}: {
  readonly sourceId: string;
  readonly paused?: boolean;
  readonly words: SourcePairingWordsWire;
}) {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const create = useCreatePairingLink(sourceId);
  const setGate = useSetOwnerGate(sourceId);
  const pairingHintId = useId();
  const [live, setLive] = useState<LiveLink | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [resumed, setResumed] = useState(false);
  const [confirmingOff, setConfirmingOff] = useState(false);
  const [turnedOn, setTurnedOn] = useState(false);
  const [pairingRequired, setPairingRequired] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const pairing = useQuery(pairingQueryOptions(sourceId, live === null ? null : POLL_MS));
  const paired = pairing.data?.paired_account ?? null;

  useEffect(() => {
    // Back from Google, in the middle of this: say so, and let the person press it again.
    // Both asked, never short-circuited: either intent the person comes back with is claimed here.
    const fromLink = stepUp.claimResumed("create-pairing-link");
    const fromSwitch = stepUp.claimResumed("switch-owner-gate");
    if (fromLink || fromSwitch) setResumed(true);
  }, [stepUp]);

  // The countdown, once a second while a link is showing.
  useEffect(() => {
    if (live === null) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [live]);

  const secondsLeft = live === null ? 0 : (Date.parse(live.expires_at) - now) / 1_000;
  const used = live !== null && paired !== null && paired.paired_at !== live.pairedAtBefore;
  const expired = live !== null && secondsLeft <= 0;

  // A used or expired link is dropped: the poll stops with it, and the panel shows what is true now. A
  // used one also linked an account, which moved every group waiting for the link: the group list, when
  // the page draws one, is read again so it stops saying so.
  useEffect(() => {
    if (used) void queryClient.invalidateQueries({ queryKey: admissionsQueryKey(sourceId) });
    if (used || expired) setLive(null);
  }, [used, expired, queryClient, sourceId]);

  async function createLink() {
    if (paused) return;
    setFailure(null);
    setResumed(false);
    const pairedAtBefore = paired?.paired_at ?? null;
    try {
      const minted = await create.mutateAsync();
      setNow(Date.now());
      setLive({ ...minted, pairedAtBefore });
    } catch (error) {
      if (!stepUp.offer(error, "create-pairing-link")) setFailure(error);
    }
  }

  /** The switch, either way — the step-up is taken when it is pressed, and nothing is replayed after it. */
  async function switchGate(on: boolean) {
    if (paused) return;
    setFailure(null);
    setResumed(false);
    setTurnedOn(false);
    if (on && paired === null) {
      setPairingRequired(true);
      return;
    }
    setPairingRequired(false);
    try {
      await setGate.mutateAsync(on);
      setTurnedOn(on);
    } catch (error) {
      if (!stepUp.offer(error, "switch-owner-gate")) setFailure(error);
    }
  }

  if (pairing.isError) {
    return (
      <Panel>
        <InlineFailure error={pairing.error} />
      </Panel>
    );
  }
  if (pairing.data === undefined) {
    return (
      <Panel>
        <Skeleton rows={3} />
      </Panel>
    );
  }
  const gateOn = pairing.data.gate_on;
  const needsLink = paired === null && (gateOn || pairingRequired || live !== null);

  return (
    <Panel>
      <p id={pairingHintId} className={styles.sectionLine} role={pairingRequired && paired === null ? "status" : undefined}>
        {paired === null
          ? needsLink ? words.prompt : words.linking_optional
          : linkedLine(words, paired, calendarDate(paired.paired_at))}
      </p>

      <label className={styles.gateSwitch}>
        <input
          type="checkbox"
          role="switch"
          className={styles.fieldCheckbox}
          checked={gateOn}
          aria-invalid={pairingRequired && paired === null ? true : undefined}
          aria-describedby={pairingRequired && paired === null ? pairingHintId : undefined}
          disabled={paused || setGate.isPending}
          onChange={() => (gateOn ? setConfirmingOff(true) : void switchGate(true))}
        />
        {words.gate_switch}
      </label>
      {gateOn && turnedOn ? <p className={styles.sectionFacts}>{words.gate_on_note}</p> : null}

      <div className={styles.sectionActions}>
        {!gateOn || paired !== null ? (
          <a
            className={pairingRequired && paired === null ? "link" : styles.primaryAction}
            href={pairing.data.add_to_group_url}
            target="_blank"
            rel="noreferrer noopener"
          >
            {words.add_to_group}
          </a>
        ) : null}
        <Button
          tone={paired === null && (gateOn || pairingRequired) ? "primary" : "secondary"}
          disabled={paused || create.isPending}
          onClick={() => void createLink()}
        >
          {paired === null ? words.create_link : words.link_again}
        </Button>
      </div>

      {resumed ? <p className={styles.sectionFacts}>{copy.stepUp.resumed}</p> : null}
      {failure === null ? null : <InlineFailure error={failure} />}

      {live === null || used || expired ? null : (
        <div className={styles.pairingLink}>
          <QrCode value={live.link} />
          <p className={styles.sectionLine}>
            <a className="link" href={live.link} target="_blank" rel="noreferrer noopener">
              {live.link}
            </a>
          </p>
          <p className={styles.sectionFacts} role="timer">
            {copy.sourceDetail.pairingLinkExpires(countdown(secondsLeft))}
          </p>
        </div>
      )}

      <ConfirmDialog
        open={confirmingOff}
        onOpenChange={(open) => {
          if (!open) setConfirmingOff(false);
        }}
        title={words.gate_switch}
        description={words.gate_off_warning}
        cancelLabel={copy.sourceDetail.gateSwitch.cancel}
        confirmLabel={copy.sourceDetail.gateSwitch.confirmOff}
        confirmTone="danger"
        onConfirm={() => {
          setConfirmingOff(false);
          void switchGate(false);
        }}
      />
    </Panel>
  );
}
