import { useEffect, useRef } from "react";
import type { UseFormRegisterReturn } from "react-hook-form";
import { MAX_DATABASE_CA_BYTES, type DatabaseTlsModeWire } from "@moat8/contract";
import { copy } from "../copy.js";
import { readPastedCa } from "../dashboard/pasted-ca.js";
import styles from "./screens.module.css";

/**
 * **A database login's TLS block, as both of its forms draw it**  —
 * the connect form (`source-connect.tsx`) and the edit form on the Source's page (`source-detail.tsx`),
 * as `paste-key.tsx` holds what the two token forms share. Keyed on the `direct_connection` path, never
 * on a Source.
 */

/** The modes a CA goes with: both verification modes may use a custom CA. */
function takesCa(mode: DatabaseTlsModeWire): boolean {
  return mode === "verify-full" || mode === "verify-ca";
}

/** The CA the login carries: the box's text on a mode that takes one, when there is any. */
export function caToSend(mode: DatabaseTlsModeWire, ca: string, customCa: boolean): string | undefined {
  return customCa && takesCa(mode) && ca.trim() !== "" ? ca : undefined;
}

/**
 * What is wrong with the CA box for this mode, as its field sentence — or `undefined`. A mode that
 * takes no CA ignores the box: what was typed there is not sent.
 */
export function caProblem(mode: DatabaseTlsModeWire, ca: string, customCa: boolean): string | undefined {
  if (!customCa || !takesCa(mode)) return undefined;
  const sent = caToSend(mode, ca, customCa);
  if (sent === undefined) return copy.databaseConnect.caMissing;
  const read = readPastedCa(sent);
  return read.ok ? undefined : copy.databaseConnect.caRefused(read.reason);
}

/** Off a tunnel, the modes offered (§5.2); *No TLS* joins them through a bastion. */
const TLS_MODES_OFF_A_TUNNEL: readonly DatabaseTlsModeWire[] = ["encrypt", "verify-ca", "verify-full"];
/** All four: through a bastion, or off one while a pasted `sslmode=disable` holds *No TLS* (refused at the field). */
const TLS_MODES_WITH_NO_TLS: readonly DatabaseTlsModeWire[] = ["off", ...TLS_MODES_OFF_A_TUNNEL];

/**
 * **The TLS section: the mode, and the CA box on a mode that verifies**.
 *
 * *No TLS* is never offered off a tunnel — plaintext over the internet is not (§5.2, ⚑ owner). It is
 * listed only while the form holds it, which only a pasted `sslmode=disable` does, and then with the
 * line that says why Connect refuses it; any other choice takes it off the list. **Through a bastion**
 * all four are offered: the hop is encrypted and authenticated by SSH and its pinned host key.
 */
export function DatabaseTlsSection({
  mode,
  tunnelled,
  modeRegistration,
  caRegistration,
  customCa,
  customCaRegistration,
  onCaFile,
  caError,
}: {
  readonly mode: DatabaseTlsModeWire;
  /** The login goes through an SSH bastion, where *No TLS* is offered too. */
  readonly tunnelled: boolean;
  readonly modeRegistration: UseFormRegisterReturn;
  readonly caRegistration: UseFormRegisterReturn;
  readonly customCa: boolean;
  readonly customCaRegistration: UseFormRegisterReturn;
  readonly onCaFile: (ca: string, error?: string) => void;
  readonly caError: string | undefined;
}) {
  const fileReader = useRef<FileReader | null>(null);
  useEffect(() => () => fileReader.current?.abort(), [customCa, mode]);
  const offered = tunnelled || mode === "off" ? TLS_MODES_WITH_NO_TLS : TLS_MODES_OFF_A_TUNNEL;
  return (
    <>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="database-tls-mode">
          {copy.databaseConnect.tlsLabel}
        </label>
        <select id="database-tls-mode" className={styles.fieldControl} {...modeRegistration}>
          {offered.map((option) => (
            <option key={option} value={option}>
              {copy.databaseConnect.tlsModes[option]}
            </option>
          ))}
        </select>
        {mode === "off" && tunnelled ? <p className={styles.fieldHint} role="status">{copy.databaseConnect.tlsOffHint}</p> : null}
        {mode === "off" && !tunnelled ? (
          <p className={styles.fieldError} role="alert">
            {copy.databaseConnect.tlsOffNeedsBastion}
          </p>
        ) : null}
      </div>
      {takesCa(mode) ? (
        <div className={styles.field}>
          <label className={styles.fieldLabel}>
            <input type="checkbox" className={styles.fieldCheckbox} {...customCaRegistration} /> {copy.databaseConnect.caSwitch}
          </label>
          <p className={styles.fieldHint}>{copy.databaseConnect.caTrustHint}</p>
          {customCa ? (
            <>
              <label className={styles.fieldLabel} htmlFor="database-tls-ca-file">{copy.databaseConnect.caFileLabel}</label>
              <input
                id="database-tls-ca-file"
                type="file"
                accept=".pem,.crt,.cer"
                className={styles.fieldControl}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file === undefined) return;
                  // Clear the previous CA before reading: a failed upload must not reuse it.
                  fileReader.current?.abort();
                  onCaFile("");
                  if (file.size > MAX_DATABASE_CA_BYTES) {
                    onCaFile("", copy.databaseConnect.caRefused("too_large"));
                    return;
                  }
                  const reader = new FileReader();
                  fileReader.current = reader;
                  reader.onerror = () => onCaFile("", copy.databaseConnect.caFileFailed);
                  reader.onload = () => {
                    const ca = String(reader.result ?? "");
                    const read = readPastedCa(ca);
                    onCaFile(read.ok ? ca : "", read.ok ? undefined : copy.databaseConnect.caRefused(read.reason));
                  };
                  reader.readAsText(file);
                }}
              />
              <label className={styles.fieldLabel} htmlFor="database-tls-ca">{copy.databaseConnect.caLabel}</label>
              <p className={styles.fieldHint}>{copy.databaseConnect.caHint}</p>
              <textarea
                id="database-tls-ca"
                placeholder={"-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----"}
                rows={4}
                className={styles.fieldControl}
                autoComplete="off"
                spellCheck={false}
                {...caRegistration}
                onChange={(event) => {
                  fileReader.current?.abort();
                  void caRegistration.onChange(event);
                }}
              />
              {caError === undefined ? null : (
                <p className={styles.fieldError} role="alert">
                  {caError}
                </p>
              )}
            </>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
