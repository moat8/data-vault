import { Fragment, useEffect, useState } from "react";
import type { UseFormRegisterReturn } from "react-hook-form";
import type { SourceInstallGuideWire } from "@moat8/contract";
import { isApiFailure } from "../api/api-failure.js";
import { copy } from "../copy.js";
import { Button } from "../ui/Button.js";
import { InlineFailure } from "../ui/Failure.js";
import styles from "./screens.module.css";

/**
 * **The two halves of pasting a key that both screens draw the same way**: the field, and what a refusal says.
 *
 * `/sources/new/:sourceType` draws them to connect a Source; `/sources/:id` draws them to repair one
 * whose key stopped working. It is the same thing copied from the same provider page and refused by
 * the same probe for the same reasons, so it is labelled and refused in the same words — the
 * Source's own, from the catalog's `install`, and never a provider word typed here.
 */

/**
 * **The key field** — label, hint, a `password` input and its required-field line.
 *
 * ⚠ **A `password`**, and `autoComplete="off"` because there is nothing here for a password manager to
 * have saved. The label is the provider's name for the thing, verbatim, so a person can match it to the
 * page they are copying from; a Source with no guide gets the app's generic *Key*.
 */
export function KeyField({
  id,
  install,
  registration,
  missing,
  hint,
}: {
  readonly id: string;
  readonly install: SourceInstallGuideWire | null;
  readonly registration: UseFormRegisterReturn;
  /** The form's own validation said the field is empty. Said at the field, not above it. */
  readonly missing: boolean;
  /**
   * The form's own hint in place of the Source's — the database edit's *Leave empty to keep it.*, where
   * the Source's hint points at a guide the page does not show.
   */
  readonly hint?: string;
}) {
  const shown = hint ?? install?.credential_hint;
  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {install?.credential_label ?? copy.sourceConnect.keyLabel}
      </label>
      {shown === undefined ? null : <p className={styles.fieldHint}>{shown}</p>}
      <input
        id={id}
        type="password"
        className={styles.fieldControl}
        autoComplete="off"
        spellCheck={false}
        {...registration}
      />
      {missing ? (
        <p className={styles.fieldError} role="alert">
          {copy.sourceConnect.fieldRequired}
        </p>
      ) : null}
    </div>
  );
}

/**
 * **A refusal from either token route.**
 *
 * `token_missing_scopes` is the one that earns its own shape rather than a sentence, and it is the
 * whole reason the pre-check exists: *"that key works, but the install is short of something"* is a
 * different mistake from *"that key is wrong"*, with a different repair, and it is far the likelier
 * one for somebody who performed the install themselves. The list under it and the repair are the
 * **Source's** own words — the repair happens in the provider's console, where the alternative is a
 * Source that quietly reads nothing for months.
 *
 * `different_account` is reachable only from the repair, and it is the guard that stops a
 * colleague's narrower key silently retiring what the previous owner could see.
 *
 * Everything else falls to the sentence map, and `503 request_failed` deliberately falls past it to
 * the generic failure: the key may well be fine, and saying it was rejected would be a lie.
 */
export function PasteFailure({
  failure,
  install,
}: {
  readonly failure: unknown;
  readonly install: SourceInstallGuideWire | null;
}) {
  const reason = isApiFailure(failure) ? failure.refusalReason() : null;
  if (reason === null) return <InlineFailure error={failure} />;

  const missing = isApiFailure(failure) ? failure.missingGrants() : null;

  return (
    <div className={styles.refusal} role="alert">
      <p className={styles.fieldError}>{copy.sourceConnect.refused(reason)}</p>
      {missing === null ? null : (
        <>
          <p className={styles.fieldHint}>
            {copy.sourceConnect.missingGrants} {missing}
          </p>
          {install === null ? null : (
            <p className={styles.fieldHint}>
              <ProviderText text={install.missing_grants_repair} />
            </p>
          )}
        </>
      )}
    </div>
  );
}

/**
 * ⚠⚠ **The question before taking a provider's delivery from another service**.
 *
 * Drawn when a token route answers `webhook_in_use_requires_confirmation` with a warning that parses —
 * keyed on that refusal reason, never on an AuthKind. The warning is the **route's** sentence, rendered
 * whole: it names the other service's host, and the route that enforces the confirmation is its one
 * author. Only the two buttons are this app's words. Nothing was written when the question was asked,
 * so there is nothing to undo on *Cancel*.
 */
export function TakeoverQuestion({
  warning,
  pending,
  onConfirm,
  onCancel,
}: {
  readonly warning: string;
  /** The confirmed request is in flight; neither button may send a second. */
  readonly pending: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  return (
    <div className={`${styles.stepWarning} ${styles.takeover}`} role="alert">
      <p className={styles.stepWarningBody}>{warning}</p>
      <div className={styles.takeoverActions}>
        <Button tone="danger" disabled={pending} onClick={onConfirm}>
          {copy.sourceConnect.takeover.confirm}
        </Button>
        <Button tone="ghost" disabled={pending} onClick={onCancel}>
          {copy.sourceConnect.takeover.cancel}
        </Button>
      </div>
    </div>
  );
}

/**
 * **The takeover question's state, for either paste form** — the
 * connect screen's form and the repair's hold it the same way, so it is written once.
 *
 * - `warning` is the route's warning while the question is on screen, `null` when none is asked.
 * - `ask(error)` puts the question on screen when `error` is the takeover refusal with a warning that
 *   parses, and answers whether it did; for every other failure it withdraws any question and answers
 *   `false`, and the caller shows the failure.
 * - ⚠ **Any edit to the form withdraws it** (`subscribe` is react-hook-form's `watch`): a confirmation is
 *   only ever for the form it was asked about — a different key is a different account, whose delivery
 *   nobody has been asked about.
 */
export function useTakeoverQuestion(subscribe: (onChange: () => void) => { unsubscribe(): void }): {
  readonly warning: string | null;
  ask(error: unknown): boolean;
  withdraw(): void;
} {
  const [warning, setWarning] = useState<string | null>(null);
  useEffect(() => {
    const subscription = subscribe(() => setWarning(null));
    return () => subscription.unsubscribe();
  }, [subscribe]);
  return {
    warning,
    ask(error) {
      const asked = isApiFailure(error) ? error.takeoverWarning() : null;
      setWarning(asked);
      return asked !== null;
    },
    withdraw: () => setWarning(null),
  };
}

/**
 * A served sentence with the provider's own labels — `**Install App**` — drawn as labels, so a
 * person can tell what to look for on the provider's screen from the words around it.
 *
 * `link` draws its first occurrence as a link, found **after** the labels are cut out, so a link inside
 * a label (`**Settings → Developer**`) leaves the label's `**` pair whole.
 */
export function ProviderText({
  text,
  link,
}: {
  readonly text: string;
  readonly link?: { readonly words: string; readonly href: string };
}) {
  let linked = false;
  const withLink = (part: string) => {
    const at = link === undefined || linked ? -1 : part.indexOf(link.words);
    if (link === undefined || at < 0) return part;
    linked = true;
    return (
      <>
        {part.slice(0, at)}
        <a className="link" href={link.href} target="_blank" rel="noreferrer noopener">
          {link.words}
        </a>
        {part.slice(at + link.words.length)}
      </>
    );
  };
  // `split` with a capturing group alternates plain text and labels: even indices plain, odd labels.
  return (
    <>
      {text.split(/\*\*(.+?)\*\*/g).map((part, index) =>
        index % 2 === 0 ? (
          <Fragment key={index}>{withLink(part)}</Fragment>
        ) : (
          <b key={index} className={styles.providerLabel}>
            {withLink(part)}
          </b>
        ),
      )}
    </>
  );
}
