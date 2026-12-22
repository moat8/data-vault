import { useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  ALL_CONNECTIONS,
  DEVICE_NAME_MAX_LENGTH,
  type ConnectionScopeWire,
  type DashboardConnectionWire,
  type DashboardDeviceWire,
  type DashboardSetupCodeWire,
  type FileFiltersWire,
} from "@moat8/contract";
import { copy } from "../copy.js";
import { connectionLabel } from "../dashboard/connection-line.js";
import {
  connectionsQueryOptions,
  devicesQueryOptions,
  useCancelSetupCode,
  useRenameDevice,
  useRevokeDevice,
} from "../dashboard/queries.js";
import { calendarDate, duration, relativeTime } from "../format/intl.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { cx } from "../ui/cx.js";
import { ConfirmDialog } from "../ui/Dialog.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { ChevronDownIcon } from "../ui/icons.js";
import { PageHeader } from "../ui/PageHeader.js";
import { Skeleton } from "../ui/Skeleton.js";
import { Applications } from "./applications.js";
import { useDesktopDownloadsEnabled, useSourceCodeUrl } from "../billing/enabled.js";
import { ClientInstall, useInstallChoice } from "./client-install.js";
import styles from "./screens.module.css";

/**
 * **`/devices` — standard devices, their pending codes, then connected Applications.**
 *
 * The order is the point. A Device *receives your files*; a Setup code is *the middle of adding
 * one*, not a peer of one. The second list is usually empty and disappears when it is — it exists
 * because a minted code is a live secret with a clock on it, and a secret nobody can see is a secret
 * nobody can cancel.
 *
 * ## What a row says, and what it refuses to
 *
 * Name, last seen, what it can read, and one control. One click down, what the device last reported
 * about itself — client, platform, IP, when it last pulsed — which is the whole answer when a device
 * stopped syncing.  The code
 * hash and the id are still never shown.
 *
 * The name starts as the one typed when the code was minted, and *Rename* changes it in place.
 * `last_seen_at` is the liveness signal and is not dressed up as *online* / *offline* — a laptop that
 * is shut is not broken.
 *
 * **Turned-off devices stay**, behind a disclosure. The row is the record that the Device existed
 * and when it stopped being trusted; nothing filters it out to pretend it never happened.
 *
 * ## Rename and defensive controls remain ungated
 *
 * Turning a device off and cancelling a code are both **defensive**: they are what a
 * person reaches for the moment a laptop is stolen or a code went somewhere it should not have. A
 * control that stops working in the moment it is needed is not a control, so there is no step-up
 * for those controls. Scope editing has its own recent-auth screen. Renaming is not defensive, but it grants nothing: the name
 * is display only and never reaches the device.
 */
export function DevicesScreen() {
  const devices = useQuery(devicesQueryOptions());
  const data = devices.data;
  const standardDevices = data?.devices.filter((device) => device.kind === "standard") ?? [];
  const standardSetupCodes = data?.setup_codes.filter((code) => code.kind === "standard") ?? [];
  // Names for the sources a key reads. Read once — the poll belongs to the Sources screen.
  const connections = useQuery({ ...connectionsQueryOptions(), refetchInterval: false }).data?.connections;

  return (
    <>
      <PageHeader title={copy.devices.title} lede={copy.devices.lede} />

      {data === undefined && devices.isError ? (
        <ScreenFailure error={devices.error} onRetry={() => void devices.refetch()} />
      ) : null}

      <div className={styles.sections}>
        {data ? <InstallPanel /> : null}
        {data ? (
          <DeviceList devices={standardDevices} codes={standardSetupCodes} connections={connections} />
        ) : devices.isError ? null : (
          <Panel>
            <Skeleton rows={3} />
          </Panel>
        )}
        <Applications />
      </div>
    </>
  );
}

/** Install only, above the lists: the code is `/devices/new`'s, one click away in the Devices panel. */
function InstallPanel() {
  const [choice, setChoice] = useInstallChoice();
  const desktopDownloads = useDesktopDownloadsEnabled();
  const sourceCodeUrl = useSourceCodeUrl();

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.devices.installTitle}</h2>
      <p className={styles.sectionLine}>{copy.devices.installLede}</p>
      <ClientInstall choice={choice} onChange={setChoice} downloadsAvailable={desktopDownloads} sourceCodeUrl={sourceCodeUrl} />
    </Panel>
  );
}

type Connections = readonly DashboardConnectionWire[] | undefined;

function DeviceList({
  devices,
  codes,
  connections,
}: {
  readonly devices: readonly DashboardDeviceWire[];
  readonly codes: readonly DashboardSetupCodeWire[];
  readonly connections: Connections;
}) {
  const revoke = useRevokeDevice();
  const [showTurnedOff, setShowTurnedOff] = useState(false);
  // One row open at a time, across both lists.
  const [openId, setOpenId] = useState<string | null>(null);
  const toggle = (id: string) => setOpenId((current) => (current === id ? null : id));
  const [deleteData, setDeleteData] = useState(false);
  const [confirming, setConfirming] = useState<DashboardDeviceWire | null>(null);
  const [failure, setFailure] = useState<{ readonly deviceId: string; readonly error: unknown } | null>(null);

  const live = devices.filter((device) => device.revoked_at === null);
  const turnedOff = devices.filter((device) => device.revoked_at !== null);

  async function turnOff(device: DashboardDeviceWire) {
    setFailure(null);
    try {
      await revoke.mutateAsync({deviceId: device.id, deleteData: deleteData && device.data_deletion_supported === true});
    } catch (error) {
      // At the control that failed, which is this row's. No optimistic removal ever
      // happened, so there is nothing to take back.
      setFailure({ deviceId: device.id, error });
    }
  }

  return (
    <Panel>
      <div className={styles.deviceListHeader}>
        <h2 className={cx(styles.sectionTitle, styles.stepHeaderTitle)}>{copy.devices.title}</h2>
        <Link to="/devices/new" className={styles.headerAction}>
          {copy.devices.add}
        </Link>
      </div>
      {live.length === 0 ? (
        <p className={styles.sectionLine}>{copy.devices.empty}</p>
      ) : (
        <ul className={styles.rows}>
          {live.map((device) => (
            <DeviceRow
              key={device.id}
              device={device}
              connections={connections}
              open={openId === device.id}
              onToggle={() => toggle(device.id)}
              failure={failure?.deviceId === device.id ? failure.error : null}
              action={
                <Button tone="secondary" size="sm" disabled={revoke.isPending} onClick={() => setConfirming(device)}>
                  {copy.devices.turnOff}
                </Button>
              }
            />
          ))}
        </ul>
      )}

      {turnedOff.length === 0 ? null : (
        <div className={styles.disclosure}>
          <Button tone="ghost" size="sm" onClick={() => setShowTurnedOff((shown) => !shown)}>
            {showTurnedOff ? copy.devices.hideTurnedOff(turnedOff.length) : copy.devices.showTurnedOff(turnedOff.length)}
          </Button>
          {showTurnedOff ? (
            <ul className={styles.rows}>
              {turnedOff.map((device) => (
                <DeviceRow
                  key={device.id}
                  device={device}
                  connections={connections}
                  open={openId === device.id}
                  onToggle={() => toggle(device.id)}
                  failure={null}
                  action={null}
                />
              ))}
            </ul>
          ) : null}
        </div>
      )}

      {codes.length === 0 ? null : <PendingCodes codes={codes} connections={connections} />}

      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) { setConfirming(null); setDeleteData(false); }
        }}
        title={copy.devices.turnOffConfirm.title}
        description={deleteData ? copy.devices.turnOffConfirm.deleteDescription : copy.devices.turnOffConfirm.description}
        cancelLabel={copy.devices.turnOffConfirm.cancel}
        confirmLabel={copy.devices.turnOffConfirm.confirm}
        confirmTone="danger"
        onConfirm={() => {
          if (confirming) void turnOff(confirming);
        }}
      >
        <label className={styles.check}>
          <input type="checkbox" checked={deleteData} disabled={confirming?.data_deletion_supported !== true}
            onChange={(event) => setDeleteData(event.target.checked)} />
          {copy.devices.turnOffConfirm.deleteData}
        </label>
        <p className={styles.rowMeta}>{confirming?.data_deletion_supported === true
          ? copy.devices.turnOffConfirm.deleteHelp : copy.devices.turnOffConfirm.deleteUnsupported}</p>
      </ConfirmDialog>
    </Panel>
  );
}

function DeviceRow({
  device,
  connections,
  open,
  onToggle,
  failure,
  action,
}: {
  readonly device: DashboardDeviceWire;
  readonly connections: Connections;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly failure: unknown;
  readonly action: ReactNode;
}) {
  const seen =
    device.revoked_at !== null
      ? copy.devices.turnedOff(relativeTime(device.revoked_at))
      : device.last_seen_at === null
        ? copy.devices.neverSeen
        : copy.devices.lastSeen(relativeTime(device.last_seen_at));

  const detailsId = useId();
  const [renaming, setRenaming] = useState(false);

  return (
    <li className={styles.row}>
      <button
        type="button"
        className={styles.rowDisclose}
        aria-label={copy.devices.detailsFor(device.name)}
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={onToggle}
      >
        <ChevronDownIcon width={16} height={16} />
      </button>
      <div className={styles.rowMain}>
        {renaming ? (
          <RenameForm device={device} onDone={() => setRenaming(false)} />
        ) : (
          <p className={styles.rowName}>{device.name}</p>
        )}
        {device.data_deletion_requested_at ? <p className={styles.rowMeta}>{copy.devices.turnOffConfirm.deleteRequested}</p> : null}
        <ScopeMeta lead={seen} sources={device.sources} fileFilters={device.file_filters ?? null} connections={connections} />
        {failure === null ? null : <InlineFailure error={failure} />}
      </div>
      {/* While renaming, the form's own Save and Cancel are the row's controls. */}
      {renaming ? null : (
        <div className={styles.rowActions}>
          <Button tone="ghost" size="sm" onClick={() => setRenaming(true)}>
            {copy.devices.rename}
          </Button>
          {action}
        </div>
      )}
      {open ? <DeviceDetails device={device} id={detailsId} /> : null}
    </li>
  );
}

/**
 * **Renaming, in place** — the name line becomes a field, prefilled, with Save and Cancel beside it.
 * Enter saves, Escape leaves. Saving an unchanged name just closes the field rather than writing.
 *
 * No confirmation and no step-up: the name is display only, never an authorization input, so there is
 * nothing to protect. The server normalises it by the rule the mint uses and the refetched list shows
 * what it kept; a failure stays at the field, where the person is.
 */
function RenameForm({ device, onDone }: { readonly device: DashboardDeviceWire; readonly onDone: () => void }) {
  const rename = useRenameDevice();
  const [name, setName] = useState(device.name);
  const [failure, setFailure] = useState<unknown>(null);
  const inputId = useId();
  const normalised = name.trim().replaceAll(/\s+/g, " ");

  async function save() {
    if (normalised === "") return;
    if (normalised === device.name) {
      onDone();
      return;
    }
    setFailure(null);
    try {
      await rename.mutateAsync({ deviceId: device.id, name });
      onDone();
    } catch (error) {
      setFailure(error);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    onDone();
  }

  return (
    <form
      className={styles.renameForm}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label htmlFor={inputId} className={styles.visuallyHidden}>
        {copy.devices.renameLabel(device.name)}
      </label>
      <input
        id={inputId}
        className={cx(styles.fieldControl, styles.renameInput)}
        maxLength={DEVICE_NAME_MAX_LENGTH}
        autoComplete="off"
        // The person just asked to type here; the field appearing without the caret in it would be a
        // second click for nothing.
        autoFocus
        required
        aria-required="true"
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <Button type="submit" tone="primary" size="sm" disabled={normalised === "" || rename.isPending}>
        {copy.devices.renameSave}
      </Button>
      <Button tone="ghost" size="sm" disabled={rename.isPending} onClick={onDone}>
        {copy.devices.renameCancel}
      </Button>
      {failure === null ? null : <InlineFailure error={failure} />}
    </form>
  );
}

/** What the device last reported about itself, only the facts it has. */
function DeviceDetails({ device, id }: { readonly device: DashboardDeviceWire; readonly id: string }) {
  const { detail } = copy.devices;
  const report = useQuery({ ...devicesQueryOptions(), enabled: false });
  const entries = [
    [detail.client, [device.client_name, device.client_version].filter(Boolean).join(" ") || null],
    [detail.clientKind, device.client_kind === null ? null : copy.devices.clientKind[device.client_kind]],
    [detail.platform, device.platform],
    [detail.added, calendarDate(device.created_at)],
    [detail.lastSeen, device.last_seen_at === null ? null : relativeTime(device.last_seen_at)],
    [detail.lastPulse, device.last_pulse_at === null ? null : relativeTime(device.last_pulse_at)],
    [detail.ip, device.ip],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]));

  // `created_at` is always there; everything else is what the device reported.
  const reported = entries.some(([label]) => label !== detail.added);

  return (
    <>
      <dl id={id} className={styles.rowDetails}>
        {entries.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {reported ? null : <p className={styles.rowDetails}>{copy.devices.notCheckedIn}</p>}
      {device.kind === "standard" && device.revoked_at === null ? (
        <div className={styles.rowDetails}>
          <p>{device.scope_edit_supported ? copy.devices.scopeReady : copy.devices.scopeUpdate(device.client_kind)}</p>
          <p>{copy.devices.scopeReport}</p>
          {device.scope_edit_supported ? <Link to="/devices/$deviceId/scope" params={{deviceId: device.id}} className="link">{copy.deviceScope.edit}</Link> : null}
          {report.isError ? <ScreenFailure error={report.error} onRetry={() => void report.refetch()} /> : (
            <Button tone="ghost" size="sm" disabled={report.isFetching} onClick={() => void report.refetch()}>
              {copy.devices.refreshClient}
            </Button>
          )}
        </div>
      ) : null}
    </>
  );
}

/**
 * What a key may read, in words. `"all"` stays one line after the row's lead; an
 * explicit list gets a line per source with its account and filter, so what was baked into the key
 * is visible. **The ids are never rendered**: an id the connections list no longer has
 * is said as a gone source, and until that list has loaded the count stands in.
 */
function ScopeMeta({
  lead,
  sources,
  fileFilters,
  connections,
}: {
  readonly lead?: string;
  readonly sources: ConnectionScopeWire;
  readonly fileFilters: FileFiltersWire | null;
  readonly connections: Connections;
}) {
  if (sources === ALL_CONNECTIONS || connections === undefined) {
    const line = sources === ALL_CONNECTIONS ? copy.devices.readsAll : copy.devices.readsSome(sources.length);
    return (
      <p className={styles.rowMeta}>
        {lead === undefined ? line : `${lead} · ${line}`}
      </p>
    );
  }

  return (
    <>
      {lead === undefined ? null : <p className={styles.rowMeta}>{lead}</p>}
      {scopeLines(sources, fileFilters, connections).map((line, index) => (
        <p key={index} className={styles.rowMeta}>
          {line}
        </p>
      ))}
    </>
  );
}

// A uuid's hex is case-insensitive, and rows minted before the server lowercased ids may carry uppercase.
function sameId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function scopeLines(
  sources: readonly string[],
  fileFilters: FileFiltersWire | null,
  connections: readonly DashboardConnectionWire[],
): string[] {
  return sources.map((id) => {
    const connection = connections.find((each) => sameId(each.id, id));
    const name =
      connection === undefined
        ? copy.devices.sourceGone
        : connectionLabel(connection.source_name, connection.account_label);
    const filter = Object.entries(fileFilters ?? {}).find(([key]) => sameId(key, id))?.[1];
    const parts = [
      ...(filter?.include?.length ? [copy.devices.filterOnly(filter.include)] : []),
      ...(filter?.exclude?.length ? [copy.devices.filterExcept(filter.exclude)] : []),
    ];
    return parts.length === 0 ? name : copy.devices.sourceFiltered(name, parts);
  });
}

/**
 * **A code waiting to be used, with the clock the server computed.**
 *
 * `expires_in_seconds`, not an `expires_at` subtracted in the browser: that would render the
 * lifetime through the visitor's own clock, which is the one clock in this system nobody validated.
 *
 * **Cancel, and never *Show again*** — only `code_sha256` is stored, so there is nothing to show. No
 * affordance here may imply the code is recoverable; a lost one is replaced, plainly.
 *
 * Cancel takes no confirmation, and that is a decision: it destroys a credential nobody has used,
 * which is the opposite direction from turning a working machine off, and a confirmation on every
 * defensive action trains people to click through the one that mattered. Rejected: a dialog for
 * symmetry with *Turn off*.
 */
function PendingCodes({
  codes,
  connections,
}: {
  readonly codes: readonly DashboardSetupCodeWire[];
  readonly connections: Connections;
}) {
  const titleId = useId();
  const cancel = useCancelSetupCode();
  const [failure, setFailure] = useState<{ readonly codeId: string; readonly error: unknown } | null>(null);

  async function cancelCode(codeId: string) {
    setFailure(null);
    try {
      await cancel.mutateAsync(codeId);
    } catch (error) {
      setFailure({ codeId, error });
    }
  }

  return (
    <section aria-labelledby={titleId}>
      <h3 id={titleId} className={styles.stepNextTitle}>{copy.devices.codesTitle}</h3>
      <ul className={styles.rows}>
        {codes.map((code) => (
          <li key={code.id} className={styles.row}>
            <div className={styles.rowMain}>
              <p className={styles.rowName}>{code.device_name ?? copy.devices.unnamedDevice}</p>
              <ScopeMeta
                sources={code.sources}
                fileFilters={code.file_filters ?? null}
                connections={connections}
              />
              <p className={styles.rowMeta}>{copy.devices.codeExpires(duration(code.expires_in_seconds))}</p>
              {failure?.codeId === code.id ? <InlineFailure error={failure.error} /> : null}
            </div>
            <div className={styles.rowActions}>
              <Button tone="secondary" size="sm" disabled={cancel.isPending} onClick={() => void cancelCode(code.id)}>
                {copy.devices.cancelCode}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
