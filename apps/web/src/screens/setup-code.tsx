import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ALL_CONNECTIONS,
  deviceScopeKey,
  mintSetupCodeRequestSchema,
  type ReplaceDeviceScopeResponseWire,
  DEVICE_NAME_MAX_LENGTH,
  FILE_FILTER_MAX_ENTRIES,
  FILE_FILTER_MAX_LENGTH,
  type FileFilterWire,
  type MintSetupCodeRequestWire,
  type MintSetupCodeResponseWire,
} from "@moat8/contract";
import { copy } from "../copy.js";
import { connectionLabel } from "../dashboard/connection-line.js";
import { connectionsQueryOptions, useMintSetupCode } from "../dashboard/queries.js";
import { relativeTime } from "../format/intl.js";
import { useStepUp } from "../session/step-up.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { CopyButton } from "../ui/CopyButton.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { Skeleton } from "../ui/Skeleton.js";
import { type InstallChoice, cliCommand, desktopLinkFor } from "./client-install.js";
import styles from "./screens.module.css";

/**
 * **Minting a Setup code, as three pieces two screens share**.
 *
 * All of this was `device-new.tsx` and its behaviour is unchanged; what moved is the boundary.
 * `/start` needs the same choice, the same step-up, the same show-once code and the same copy
 * button, and the alternative to sharing them was `/start` linking out to `/devices/new` in the
 * middle of a two-step flow — which is the abandonment the flow exists to prevent — or a second
 * implementation of the one screen in this app that handles a plaintext secret.
 *
 * **What deliberately did not move**: the sentences said *before* the choice (`showOnce`, `lostIt`)
 * and whatever a screen shows *after* the code. Show-once stated first, then the
 * choice, then the step-up, then the code. is a property of each screen's composition, and a
 * component that owned the whole sequence would have decided it for both.
 */

/**
 * The mint, its step-up and the one secret it produces.
 *
 * The code lives in this hook's state and nowhere else: the plaintext exists in the mint response
 * and in no store — only `code_sha256` is kept — so it is component state, dropped when the screen
 * is. **Never the query cache**, which outlives the screen.
 *
 * `resumed` is the return leg. Nothing is replayed across a step-up: the intent says what the person
 * was in the middle of so the screen can put them back in front of it, and pressing the control is
 * still theirs.
 */
export function useSetupCodeMint() {
  const stepUp = useStepUp();
  const mint = useMintSetupCode();

  const [minted, setMinted] = useState<MintSetupCodeResponseWire | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [resumed, setResumed] = useState(false);

  useEffect(() => {
    if (stepUp.claimResumed("mint-setup-code")) setResumed(true);
  }, [stepUp]);

  async function create(request: MintSetupCodeRequestWire) {
    setFailure(null);
    try {
      setMinted(await mint.mutateAsync(request));
    } catch (error) {
      if (!stepUp.offer(error, "mint-setup-code")) setFailure(error);
    }
  }

  return {
    minted,
    failure,
    resumed,
    pending: mint.isPending,
    create: (request: MintSetupCodeRequestWire) => void create(request),
  } as const;
}

/** What a person typed into one source's two filter fields. */
export interface FilterText {
  readonly include: string;
  readonly exclude: string;
}

/**
 * One field's text as the list the wire carries: one name per line, trimmed, blanks and repeats
 * (ignoring case) dropped — the server normalises the same way, so what is sent is what is kept.
 */
export function needlesOf(text: string): string[] {
  const lines = text.split("\n").map((line) => line.trim());
  return lines.filter(
    (line, index) => line !== "" && lines.findIndex((other) => other.toLowerCase() === line.toLowerCase()) === index,
  );
}

export function overFilterLimit(text: string): boolean {
  const needles = needlesOf(text);
  return needles.length > FILE_FILTER_MAX_ENTRIES || needles.some((needle) => needle.length > FILE_FILTER_MAX_LENGTH);
}

/**
 * The mint body, less the name `ScopeChoice` adds. `"all"` carries no filter at all; an explicit list carries one only
 * for the chosen sources that have a non-empty field, and no `file_filters` when none has.
 */
export function mintRequestOf(
  everything: boolean,
  chosen: readonly string[],
  texts: Readonly<Record<string, FilterText>>,
): Omit<MintSetupCodeRequestWire, "device_name"> {
  if (everything) return { sources: ALL_CONNECTIONS };

  const filters = chosen.flatMap((id): [string, FileFilterWire][] => {
    const include = needlesOf(texts[id]?.include ?? "");
    const exclude = needlesOf(texts[id]?.exclude ?? "");
    if (include.length === 0 && exclude.length === 0) return [];
    return [[id, { ...(include.length === 0 ? {} : { include }), ...(exclude.length === 0 ? {} : { exclude }) }]];
  });

  return filters.length === 0
    ? { sources: [...chosen] }
    : { sources: [...chosen], file_filters: Object.fromEntries(filters) };
}

/**
 * **The default is all sources, including ones connected later**.
 *
 * That is the shape that does not decay: an explicit list is a list of *Connection ids*, so a Source
 * connected next month is silently outside it, and the failure surfaces weeks later as "my agent
 * stopped seeing my new mailbox". The explicit list is still offered — the fail-closed rules on the
 * server make a stale id match nothing, with no repair and no warning badge.
 *
 * **The explicit option is absent, not disabled, when nothing is connected.** There is nothing to
 * choose from, an empty list is refused by the contract (`min(1)`) because empty denies everything,
 * and a disabled radio over an empty list asks a person to want something they cannot have.
 */
export function ScopeChoice({
  pending,
  failure,
  onCreate,
  initialName = "",
  createLabel = copy.deviceNew.create,
  initialScope,
  onCancel,
}: {
  readonly initialScope?: ReplaceDeviceScopeResponseWire;
  readonly onCancel?: () => void;
  readonly pending: boolean;
  readonly failure: unknown;
  readonly onCreate: (request: MintSetupCodeRequestWire) => void;
  /** `/connect` arrives with the name the desktop app reported; everywhere else starts empty. */
  readonly initialName?: string;
  readonly createLabel?: string;
}) {
  /**
   * `refetchInterval: false` on this observer only. This reads the list once to know what there is to choose from, and an interval here would be a
   * background request stream on a form.
   */
  const connections = useQuery({ ...connectionsQueryOptions(), refetchInterval: false });
  const available = (connections.data?.connections ?? []).map(c => ({id: c.id.toLowerCase(), label: connectionLabel(c.source_name, c.account_label)}));
  if (initialScope?.sources !== undefined && initialScope.sources !== "all") {
    for (const saved of initialScope.sources) {
      const id = saved.toLowerCase();
      if (!available.some(c => c.id === id)) available.push({id, label: copy.devices.sourceGone});
    }
  }

  // What the person calls the computer, carried by the code to the Device it becomes.
  const [name, setName] = useState(initialName);
  const [everything, setEverything] = useState(initialScope === undefined || initialScope.sources === ALL_CONNECTIONS);
  const [chosen, setChosen] = useState<readonly string[]>(initialScope?.sources === undefined || initialScope.sources === "all" ? [] : initialScope.sources.map(id => id.toLowerCase()));
  const [texts, setTexts] = useState<Readonly<Record<string, FilterText>>>(() => Object.fromEntries(Object.entries(initialScope?.file_filters ?? {}).map(([id, f]) => [id.toLowerCase(), {include: f.include?.join("\n") ?? "", exclude: f.exclude?.join("\n") ?? ""}])));

  const trimmedName = name.trim();
  const nothingChosen = !everything && chosen.length === 0;
  const overLimit =
    !everything &&
    chosen.some((id) => overFilterLimit(texts[id]?.include ?? "") || overFilterLimit(texts[id]?.exclude ?? ""));

  const request = mintRequestOf(everything, chosen, texts);
  const unchanged = initialScope !== undefined && deviceScopeKey(request.sources, request.file_filters) === deviceScopeKey(initialScope.sources, initialScope.file_filters);
  const invalid = !mintSetupCodeRequestSchema.safeParse(request).success;

  function toggle(id: string) {
    setChosen((current) => (current.includes(id) ? current.filter((each) => each !== id) : [...current, id]));
  }

  function edit(id: string, field: keyof FilterText, value: string) {
    setTexts((current) => ({ ...current, [id]: { include: "", exclude: "", ...current[id], [field]: value } }));
  }

  return (
    <Panel>
      {initialScope === undefined ? <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="device-name">
          {copy.deviceNew.nameLabel}
        </label>
        <input
          id="device-name"
          className={styles.fieldControl}
          maxLength={DEVICE_NAME_MAX_LENGTH}
          placeholder={copy.deviceNew.namePlaceholder}
          autoComplete="off"
          aria-describedby="device-name-hint"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <p id="device-name-hint" className={styles.fieldHint}>
          {copy.deviceNew.nameHint}
        </p>
      </div> : null}

      <h2 className={styles.sectionTitle}>{copy.deviceNew.scopeTitle}</h2>

      <label className={styles.choice}>
        <input type="radio" disabled={pending} name="sources" checked={everything} onChange={() => setEverything(true)} />
        <span>
          <span className={styles.choiceLabel}>{copy.deviceNew.scopeAll}</span>
          <span className={styles.choiceHint}>{copy.deviceNew.scopeAllHint}</span>
        </span>
      </label>

      {connections.data === undefined && !connections.isError ? (
        // ⚠ Not `available.length === 0` while this is still pending — `available` defaults to `[]`
        // before the read answers, and *nothing connected* is a claim about the Vault, not about a
        // query that has not come back yet.
        <Skeleton rows={2} />
      ) : available.length === 0 ? (
        <p className={styles.sectionFacts}>{copy.deviceNew.scopeNothingConnected}</p>
      ) : (
        <>
          <label className={styles.choice}>
            <input type="radio" disabled={pending} name="sources" checked={!everything} onChange={() => setEverything(false)} />
            <span className={styles.choiceLabel}>{copy.deviceNew.scopeChosen}</span>
          </label>

          {everything ? null : (
            <ul className={styles.checkList}>
              {available.map((connection) => (
                <li key={connection.id}>
                  <label className={styles.check}>
                    <input
                      type="checkbox" disabled={pending}
                      checked={chosen.includes(connection.id)}
                      onChange={() => toggle(connection.id)}
                    />
                    <span>{connection.label}</span>
                  </label>
                  {chosen.includes(connection.id) ? (
                    <>
                      <p id={`${connection.id}-filter-hint`} className={styles.fieldHint}>
                        {copy.deviceNew.filterHint}
                      </p>
                      <FilterField
                        disabled={pending}
                        id={`${connection.id}-include`}
                        hintId={`${connection.id}-filter-hint`}
                        label={copy.deviceNew.filterInclude}
                        placeholder={copy.deviceNew.filterIncludePlaceholder}
                        value={texts[connection.id]?.include ?? ""}
                        onChange={(value) => edit(connection.id, "include", value)}
                      />
                      <FilterField
                        disabled={pending}
                        id={`${connection.id}-exclude`}
                        hintId={`${connection.id}-filter-hint`}
                        label={copy.deviceNew.filterExclude}
                        placeholder={copy.deviceNew.filterExcludePlaceholder}
                        value={texts[connection.id]?.exclude ?? ""}
                        onChange={(value) => edit(connection.id, "exclude", value)}
                      />
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <div className={styles.sectionActions}>
        <Button
          tone="primary"
          disabled={pending || nothingChosen || overLimit || invalid || unchanged || (initialScope !== undefined && connections.data === undefined)}
          onClick={() => onCreate({
            ...(initialScope !== undefined || trimmedName === "" ? {} : { device_name: trimmedName }),
            ...mintRequestOf(everything, chosen, texts),
          })}
        >
          {pending ? (initialScope === undefined ? copy.deviceNew.creating : copy.deviceScope.saving) : createLabel}
        </Button>
        {onCancel ? <Button tone="ghost" disabled={pending} onClick={onCancel}>{copy.deviceScope.cancel}</Button> : null}
      </div>

      {connections.isError ? <ScreenFailure error={connections.error} onRetry={() => void connections.refetch()} /> : null}
      {nothingChosen ? <p className={styles.sectionFacts}>{copy.deviceNew.scopeEmptyChoice}</p> : null}
      {failure === null ? null : <InlineFailure error={failure} />}
    </Panel>
  );
}

function FilterField({
  disabled,
  id,
  hintId,
  label,
  placeholder,
  value,
  onChange,
}: {
  readonly disabled: boolean;
  readonly id: string;
  readonly hintId: string;
  readonly label: string;
  readonly placeholder: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      <textarea
        id={id}
        disabled={disabled}
        rows={2}
        className={styles.fieldControl}
        placeholder={placeholder}
        aria-describedby={hintId}
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {overFilterLimit(value) ? (
        <p className={styles.fieldError} role="alert">
          {copy.deviceNew.filterOverLimit(FILE_FILTER_MAX_ENTRIES, FILE_FILTER_MAX_LENGTH)}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The one moment the code is readable, said the way the chosen platform takes it: the desktop app
 * gets the code and where to paste it; the command line gets the command with the code already in
 * it, then the one that keeps it running — `enroll` syncs once, the background service keeps it
 * current. The deadline is said once, from the served `expires_at`.
 *
 * There is no *Show again*, no reveal toggle and no disabled affordance suggesting there might be.
 * What comes **after** this panel is the caller's: `/devices/new` closes with *lost it* and a
 * way back to the list, `/start` closes by waiting for the computer to arrive.
 */
export function MintedCodePanels({
  minted,
  method,
}: {
  readonly minted: MintSetupCodeResponseWire;
  readonly method: InstallChoice["method"];
}) {
  const expires = <p className={styles.sectionFacts}>{copy.deviceNew.codeExpires(relativeTime(minted.expires_at))}</p>;

  if (method !== "cli") {
    // A click, never an automatic navigation: browsers refuse to launch an app's scheme without a
    // gesture, and an app without the scheme simply does not open — the code below still pastes.
    return (
      <Panel>
        <h2 className={styles.sectionTitle}>{copy.deviceNew.codeTitle}</h2>
        <p className={styles.sectionLine}>{copy.deviceNew.desktopSteps}</p>
        <p className={styles.code}>{minted.code}</p>
        {/* One row, as before the link existed: the primary action beside *Copy code*, nothing above the code. */}
        <div className={styles.sectionActions}>
          <a className={styles.primaryActionSm} href={desktopLinkFor(minted.code)}>
            {copy.deviceNew.openInApp}
          </a>
          <CopyButton value={minted.code} label={copy.deviceNew.copyCode} />
        </div>
        {expires}
      </Panel>
    );
  }

  // Dev's CLI is `moat8-dev`, and a command for the other Flavor's binary is a dead end on this page.
  const command = cliCommand();
  const enroll = `${command} enroll ${minted.code}`;
  const service = `${command} install`;

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.deviceNew.codeTitle}</h2>
      <p className={styles.sectionLine}>{copy.deviceNew.commandLede}</p>
      <p className={styles.command}>{enroll}</p>
      {expires}
      <div className={styles.sectionActions}>
        <CopyButton value={enroll} label={copy.deviceNew.copyCommand} ariaLabel={copy.deviceNew.copyEnrollCommand} />
      </div>
      <p className={styles.sectionFacts}>{copy.deviceNew.serviceLede}</p>
      <p className={styles.command}>{service}</p>
      <div className={styles.sectionActions}>
        <CopyButton value={service} label={copy.deviceNew.copyCommand} ariaLabel={copy.deviceNew.copyServiceCommand} />
      </div>
    </Panel>
  );
}
