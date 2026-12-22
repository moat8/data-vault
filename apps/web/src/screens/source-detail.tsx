import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useIsMutating, useQuery } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import type {
  ConnectionNoticeWire,
  DashboardConnectionWire,
  DatabaseTlsModeWire,
  SourceInstallGuideWire,
} from "@moat8/contract";
import { isApiFailure } from "../api/api-failure.js";
import { type DatabaseLoginSent, copy } from "../copy.js";
import {
  archiveStateLine,
  coverageLine,
  fileCountLine,
  readLineFor,
  readLineSentence,
  readingBar,
  stateTone,
} from "../dashboard/connection-line.js";
import {
  type DisconnectWording,
  admissionWordsOf,
  disconnectWordingOf,
  pairingWordsOf,
  repairNoteOf,
  repairOf,
} from "../dashboard/catalog.js";
import {
  catalogQueryOptions,
  connectionConfigQueryOptions,
  connectionQueryOptions,
  connectionsQueryOptions,
  disconnectMutationKey,
  editDatabaseMutationKey,
  reconnectWithTokenMutationKey,
  useDisconnectConnection,
  useEditDatabase,
  useReauthorizeConnection,
  useReconnectWithToken,
} from "../dashboard/queries.js";
import { relativeTime } from "../format/intl.js";
import { useStepUp } from "../session/step-up.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { ConfirmDialog } from "../ui/Dialog.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { PageHeader } from "../ui/PageHeader.js";
import { ProgressBar } from "../ui/ProgressBar.js";
import { Skeleton } from "../ui/Skeleton.js";
import { ConnectReturnBanner } from "./connect-return.js";
import { SetupNotice } from "./setup-notice.js";
import { GroupList } from "./group-list.js";
import { PairingPanel } from "./pairing-panel.js";
import { KeyField, PasteFailure, TakeoverQuestion, useTakeoverQuestion } from "./paste-key.js";
import { DatabaseTextField, HostKeyQuestion, useHostKeyQuestion } from "./database-bastion.js";
import { DatabaseTlsSection, caProblem, caToSend } from "./database-tls.js";
import { OwnOauthClientFields } from "./source-connect.js";
import { ChooseWhatToCollect } from "./source-selection.js";
import { HistoryAction, SourceSettings } from "./source-settings.js";
import { VaultKeyPanel } from "./vault-key-panel.js";
import styles from "./screens.module.css";
import { SourceOperationPermissions } from "./source-operation-permissions.js";

/**
 * **`/sources/:id` — what this is, what it collects, and how to remove it**.
 *
 * Each section appears only when it has something true to say. *What this is* always; **the repair**
 * on `needs_reconnect` — the sign-in, a key field or a database login's edit form, chosen by the Source's
 * connect path (`RepairPanel`) — and, for a pasted key or a database login, the same panel quietly on
 * `active`; **what to collect** once the
 * Connection is `active` and its Source declares a browse tree;
 * **Remove** always, and it is still the only destructive action in the app.
 *
 * Or
 * pasting a new key. is what replaces a Credential, and the card's `Reconnect` comes here for it.
 *
 * ## Disconnect is a confirmation, not a form
 *
 * Disconnecting **deletes the files the Source exported. Not a default, not a
 * preference; it is what the action *is* (user, 2026-08-05, overruling a recommended keep/delete
 * choice). So there is no `keep_files` checkbox, the request carries no body, and the dialog's job
 * is to name three things before the person agrees: what is deleted, that it goes from **their
 * computers on their next sync**, and that **nothing changes inside the provider**. For a Source that
 * cannot be read again the last of them is false, and so is *connecting again downloads everything*:
 * there the catalog's served `disconnect_note` stands in their place.
 *
 * It does **not** warn that connecting a *different* account is a different action. `/sources/new` offers *Connect another* and never refuses a second account. and
 * the dialog still says nothing about it. The catalog is
 * where the alternative is, and it is one navigation away.
 *
 * ## Step-up, and what "resume" means here
 *
 * The operation is gated, so the refusal goes to `useStepUp().offer(…)` with the
 * `disconnect-connection` intent, the browser leaves for Google, and `apps/api` returns it to the
 * fixed `/`. The resume machinery brings it back to this address and this screen re-opens the
 * dialog — **it does not disconnect anything**. Nothing is replayed: the write is still the person's
 * click. Re-running it after re-authentication is how one click becomes two
 * disconnects.
 */
export function SourceDetailScreen({ sourceId }: { readonly sourceId: string }) {
  const detail = useQuery(connectionQueryOptions(sourceId));
  const live = useQuery({ ...connectionsQueryOptions(), enabled: detail.data?.connection.archive_status?.available === true });
  const connection = live.data?.connections.find((row) => row.id === sourceId) ?? detail.data?.connection;

  return (
    <>
      <PageHeader
        eyebrow={copy.sourceDetail.eyebrow}
        title={connection?.source_name ?? copy.sourceDetail.fallbackTitle}
        lede={connection?.account_label ?? undefined}
      />

      {/*
 * The other screen the callback can land on. `different_account` names the
 *           account this Connection was set up with, which is the half of that sentence the wire
 *           carries — the one that actually signed in is deliberately not on it.
 */}
      <ConnectReturnBanner
        expectedAccount={connection?.account_label ?? null}
        sourceType={connection?.source_type ?? null}
      />

      {/*
 * The screen a first connect lands on, which is why the setup notice is here and not only on
 *           `/`. The callback's landing is fixed and this app refuses `return_to`, so
 *           without this the second half of setup would be something a person has to go looking for.
 */}
      <SetupNotice />

      {detail.isError ? <ScreenFailure error={detail.error} onRetry={() => void detail.refetch()} /> : null}

      {connection ? (
        <div className={styles.sections}>
          {/*
 * First, above everything the Source's own page offers: something to fix outside Moat8
 *               while the Connection keeps working.
 */}
          <SourceNotices sourceId={sourceId} />
          {/*
 * Under the notices, for a Source whose Owner links their own account to it — the catalog
 *               says which, and serves every word the panel shows.
 */}
          <SourcePairing sourceId={sourceId} sourceType={connection.source_type} paused={connection.tariff_paused} />
          {/*
 * Under the pairing panel, the groups the Source has heard from — read-only, and again only
 *               when the catalog serves its words.
 */}
          <SourceGroupList sourceId={sourceId} sourceType={connection.source_type} />
          <WhatThisIs connection={connection} />
          <OperationPermissionPanel connection={connection} />
          {/* The repair, right under the state that calls for it — see the panels' own notes. */}
          {connection.state === "needs_reconnect" && !connection.tariff_paused ? <RepairPanel connection={connection} /> : null}
          {/*
 * And the tree only once there is a live Credential behind it: `browse` demands `active`,
 *               so a picker on any other state is a screen full of refusals.
 */}
          {connection.state === "active" && !connection.tariff_paused ? <ChooseWhatToCollect sourceId={sourceId} /> : null}
          {/* The Source's own settings, generated from its schema. Offered on `active` alone for a
              different reason from the tree's: a config write forces the next read to be a full one
              and can narrow what is kept, and neither is a thing to do to a Connection whose
              credential is broken and whose next read will not happen. */}
          {connection.state === "active" && !connection.tariff_paused ? <SourceSettings sourceId={sourceId} archiveStatus={connection.archive_status} /> : null}
          {connection.state !== "active" && connection.archive_status?.available ? <Panel>
            <HistoryAction sourceId={sourceId} status={connection.archive_status} />
          </Panel> : null}
          {/*
 * On a working Source the same panel is quiet and low on the page — a pasted key, or a
 *               database login's edit form.
 *               One component, so there is never a second section with its title.
 */}
          {connection.state === "active" && !connection.tariff_paused ? <RepairPanel connection={connection} /> : null}
          <RemoveThisSource sourceId={sourceId} sourceType={connection.source_type} />
        </div>
      ) : detail.isError ? null : (
        <div className={styles.sections}>
          <Panel>
            <Skeleton height="72px" />
          </Panel>
          <Panel>
            <Skeleton height="120px" />
          </Panel>
          <Panel>
            <Skeleton height="72px" />
          </Panel>
        </div>
      )}
    </>
  );
}

/**
 * **Which repair, chosen by the Source's connect path**.
 *
 * ⚠ **The branch is the catalog's `connect_via`, joined on the source type by `repairOf`, and never
 * an AuthKind name** — the same branch `/sources/new/:sourceType` makes, for the same reason: adding a
 * Source is zero edits here. The Connection view does not carry it, and does not need to: the catalog
 * is one cached query, and the same join is how a Source's served words reach this screen. The card's
 * `Reconnect` asks `repairOf` too, so it never points at a page with no panel on it.
 *
 * ⚠ **Why this is not a detail.** Before it, every Source got the sign-in panel. A Source added by
 * pasting a key is refused that route `409 wrong_connect_path`, whose sentence says *go back and start
 * again* — and starting again means a disconnect, which deletes the files. For a key that merely
 * expired, the most ordinary thing that happens to one, that is the wrong road entirely.
 *
 * A Source the catalog does not know, or knows with no connect path, gets **no panel**: both routes
 * would refuse it, and an affordance a person cannot act on is a defect. The catalog failing to load
 * says so where the panel would be, with a retry, because the repair is behind it.
 */
function RepairPanel({ connection }: { readonly connection: DashboardConnectionWire }) {
  const catalog = useQuery(catalogQueryOptions());
  const broken = connection.state === "needs_reconnect";
  // On a working Source a failed catalog read is said by the Remove section below, with its retry; the
  // quiet section is not the thing a person came here for, so it does not say it twice.
  if (catalog.isError) return broken ? <ScreenFailure error={catalog.error} onRetry={() => void catalog.refetch()} /> : null;

  const sources = catalog.data?.sources ?? [];
  const repair = repairOf(connection.source_type, sources);
  const matchingSource = sources.find((source) => source.source_type === connection.source_type);
  const install = matchingSource?.install ?? null;
  const repairNote = broken ? repairNoteOf(connection.source_type, sources) : null;
  switch (repair) {
    case "pasted_token":
      return <ReplaceKey sourceId={connection.id} install={install} broken={broken} repairNote={repairNote} />;
    case "oauth_redirect":
      // Never on a working Source — the sign-in panel's own note says why.
      return broken ? (
        <ReconnectSource sourceId={connection.id} needsOwnOauthClient={matchingSource?.needs_own_oauth_client ?? false} repairNote={repairNote} />
      ) : null;
    case "direct_connection":
      // The database login's edit form: the main panel on
      // `needs_reconnect`, where saving says why; the same form, quiet, on a working Source. Through a
      // bastion, Moat8's key for this Vault beside it: the line the bastion holds, and the Vault
      // action that rotates it — keyed on the path and the route's shape, which only such a login has.
      return (
        <>
          <ChangeDatabaseLogin connection={connection} install={install} broken={broken} repairNote={repairNote} />
          {connection.via_bastion ? <VaultKeyPanel /> : null}
        </>
      );
    case null:
      return null;
    default: {
      // A third connect path is a compile error here before it is a card with a button to nowhere.
      const unhandled: never = repair;
      return unhandled;
    }
  }
}

function OperationPermissionPanel({connection}: {readonly connection: DashboardConnectionWire}) {
  const catalog = useQuery(catalogQueryOptions());
  const source = catalog.data?.sources.find(source => source.source_type === connection.source_type);
  return source?.operation_permissions && !connection.tariff_paused ? <SourceOperationPermissions sourceId={connection.id} permissions={source.operation_permissions} needsOwnClient={source.needs_own_oauth_client} /> : null;
}

/**
 * **`Replace the key` — the repair for a Source connected by pasting one**.
 *
 * A pasted key is not renewable, so its first refusal at the provider ends here with no retry, and
 * this is the whole of what a person does about it: paste a new one. The server probes it before
 * writing anything, swaps the Credential in place, and moves the Connection back to `active` — same
 * files, same read position — so the panel disappears with the state that called for it.
 *
 * - ⚠ **Drawn on arrival, with no step-up**. The owner took the
 *   gate out of both token routes and of the connect screen; this is the second screen it would have
 *   stood in front of, and it does not.
 * - **Labelled in the Source's own words**, from the catalog's `install` — the same label and hint as
 *   the connect screen, because it is the same thing copied from the same provider page.
 * - **A refusal is the connect screen's**, `PasteFailure`, which is where `different_account` becomes
 *   reachable: it is the guard that stops a colleague's narrower key silently retiring what the
 *   previous owner could see, and its sentence was written with the route.
 * - **The key does not outlive the write.** The field is cleared when the paste is accepted; on a
 *   refusal it stays, like the connect screen's, so a wrong paste is corrected rather than retyped.
 *
 * ## Also on a working Source, quietly
 *
 * A key revoked because it leaked dies at once, and for a Source whose provider drops what it cannot
 * deliver, waiting for the next read to notice leaves everything posted meanwhile at stake. So a
 * pasted-key Source offers this same section on `active` — low on the page, a secondary button, and
 * none of *reconnect needed*'s words: what broke would be false, and so would the Source's served
 * **repair note**, which is drawn only on `needs_reconnect` (*messages are being lost until you paste
 * the new key*, for Telegram). Pasting the same key again is how its secret is rotated.
 *
 * ⚠⚠ **One refusal is a question**: the provider delivering to another
 * service right now. The route's warning is drawn with *Connect anyway*, which re-sends the same key
 * with `confirm_webhook_takeover`, and *Cancel*. A different key is a different question, so any edit
 * to the field withdraws it.
 */
function ReplaceKey({
  sourceId,
  install,
  broken,
  repairNote,
}: {
  readonly sourceId: string;
  readonly install: SourceInstallGuideWire | null;
  /** `needs_reconnect`: the key has stopped working. Otherwise the Source works and this is the quiet section. */
  readonly broken: boolean;
  /** The Source's served sentence for what *reconnect needed* costs, or `null`. */
  readonly repairNote: string | null;
}) {
  const reconnect = useReconnectWithToken(sourceId);
  // A disconnect in flight on this page ends the Connection this key would go on.
  const disconnecting = useIsMutating({ mutationKey: disconnectMutationKey(sourceId) }) > 0;
  const [failure, setFailure] = useState<unknown>(null);
  const {
    register,
    handleSubmit,
    reset,
    watch,
    formState: { errors },
  } = useForm<{ token: string }>({ defaultValues: { token: "" } });
  // The route's takeover question; *Cancel* and any edit to the key withdraw it.
  const takeover = useTakeoverQuestion(watch);

  async function submit({ token }: { token: string }, confirmTakeover: boolean) {
    setFailure(null);
    try {
      // Absent rather than `false` when unconfirmed, as on the connect screen.
      await reconnect.mutateAsync({ token, ...(confirmTakeover ? { confirm_webhook_takeover: true } : {}) });
      // Clearing the field is an edit, which also withdraws a question that was answered.
      reset();
    } catch (error) {
      // The takeover refusal is a question, not a failure — unless its warning does not parse, which
      // falls to the floor sentence.
      if (!takeover.ask(error)) setFailure(error);
    }
  }

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.sourceDetail.replaceKeyTitle}</h2>
      <p className={styles.sectionLine}>{broken ? copy.sourceDetail.replaceKeyExplainer : copy.sourceDetail.replaceKeyQuiet}</p>
      {repairNote === null ? null : <p className={styles.sectionLine}>{repairNote}</p>}

      <form onSubmit={(event) => void handleSubmit((values) => submit(values, false))(event)} noValidate>
        <KeyField
          id="replace-key"
          install={install}
          registration={register("token", { required: true })}
          missing={errors.token !== undefined}
        />

        <div className={styles.sectionActions}>
          <Button tone={broken ? "primary" : "secondary"} type="submit" disabled={reconnect.isPending || disconnecting}>
            {reconnect.isPending ? copy.sourceConnect.connecting : copy.sourceDetail.reconnect}
          </Button>
        </div>

        {takeover.warning === null ? null : (
          <TakeoverQuestion
            warning={takeover.warning}
            pending={reconnect.isPending}
            onConfirm={() => void handleSubmit((values) => submit(values, true))()}
            onCancel={takeover.withdraw}
          />
        )}
        {failure === null ? null : <PasteFailure failure={failure} install={install} />}
      </form>
    </Panel>
  );
}

interface DatabaseEditValues {
  /** Empty keeps the stored password; anything else — spaces too — replaces it. */
  password: string;
  tlsMode: DatabaseTlsModeWire;
  ca: string;
  customCa: boolean;
  /** Through a bastion only: empty keeps the stored SSH user. */
  sshUser: string;
}

const DATABASE_EDIT_EMPTY: DatabaseEditValues = { password: "", tlsMode: "verify-full", ca: "", customCa: false, sshUser: "" };

/**
 * ⚠⚠ **`Change the login` — the repair of a database login, and the quiet check on a working one**. `RepairPanel`'s third branch, keyed on `connect_via`.
 *
 * **Absent means keep, and nothing about the stored login is served back** — so the form holds none of
 * it. The route is shown read-only through the Connection's name, with the line that another host,
 * database, user or bastion is a new source; the password is an empty field that keeps what is stored;
 * TLS is folded, and sent — as a whole block, mode re-picked and CA re-pasted — only while *Change TLS*
 * is open. **Save with nothing typed checks the stored login again**: that is the diagnosis the repair
 * note promises, and a refusal comes back with the probe's sentence. The form holds no host or port, so
 * each sentence is its host-free floor.
 *
 * - On `needs_reconnect` it is the main panel: the served `repair_note`, a primary *Save*.
 * - On `active` it is quiet — a secondary *Save* and no repair note — and lets a person whose reads
 *   keep failing ask why.
 * - No step-up, as on the create. A save moves nothing: the same files, the same read position.
 * - **Through a bastion** (the route starts `ssh://`, §7): the SSH user is one more empty field that
 *   keeps what is stored, *No TLS* is offered, and a bastion whose key is not the pinned one answers
 *   with the host-key box — *"the bastion's host key changed"* — whose *Trust and connect* saves with
 *   that fingerprint and re-pins the bastion's keys.
 */
function ChangeDatabaseLogin({
  connection,
  install,
  broken,
  repairNote,
}: {
  readonly connection: DashboardConnectionWire;
  readonly install: SourceInstallGuideWire | null;
  /** `needs_reconnect`: the main panel. Otherwise the Source works and this is the quiet section. */
  readonly broken: boolean;
  /** The Source's served sentence for what *reconnect needed* means here, drawn only when `broken`. */
  readonly repairNote: string | null;
}) {
  const save = useEditDatabase(connection.id);
  const tunnelled = connection.via_bastion;
  // A disconnect in flight on this page ends the Connection this login would go on.
  const disconnecting = useIsMutating({ mutationKey: disconnectMutationKey(connection.id) }) > 0;
  const [changeTls, setChangeTls] = useState(false);
  const [failure, setFailure] = useState<{ readonly error: unknown; readonly sent: DatabaseLoginSent } | null>(null);

  const {
    register,
    handleSubmit,
    reset,
    watch,
    setValue,
    setError,
    clearErrors,
    formState: { errors },
  } = useForm<DatabaseEditValues>({ defaultValues: DATABASE_EDIT_EMPTY });
  // The bastion's host-key question; any edit to the form withdraws it.
  const question = useHostKeyQuestion(watch);

  /** Folding TLS again keeps what is stored: the section's choices go, so none is judged or sent. */
  function toggleTls() {
    if (changeTls) {
      setValue("tlsMode", DATABASE_EDIT_EMPTY.tlsMode);
      setValue("ca", DATABASE_EDIT_EMPTY.ca);
      setValue("customCa", false);
      clearErrors(["tlsMode", "ca"]);
    }
    setChangeTls(!changeTls);
  }

  async function submit(values: DatabaseEditValues, hostKey: string | undefined) {
    setFailure(null);
    const ca = caToSend(values.tlsMode, values.ca, values.customCa);
    const tls = ca === undefined ? { mode: values.tlsMode } : { mode: values.tlsMode, ca };
    const sshUser = values.sshUser.trim();
    try {
      await save.mutateAsync({
        // Never trimmed: a space is part of a password. Empty is *keep*, which is absent on the wire.
        ...(values.password === "" ? {} : { password: values.password }),
        ...(changeTls ? { tls } : {}),
        ...(tunnelled && sshUser !== "" ? { ssh_user: sshUser } : {}),
        ...(hostKey === undefined ? {} : { ssh_host_key: hostKey }),
      });
      // Nothing typed outlives the write.
      reset(DATABASE_EDIT_EMPTY);
      setChangeTls(false);
    } catch (error) {
      // The host key is a question, not a failure — unless its details do not parse, which falls to the floor.
      if (!question.ask(error)) {
        setFailure({ error, sent: { host: null, port: null, tlsMode: changeTls ? values.tlsMode : null, tunnelled } });
      }
    }
  }

  const reason = failure !== null && isApiFailure(failure.error) ? failure.error.refusalReason() : null;

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.databaseEdit.title}</h2>
      {broken && repairNote !== null ? <p className={styles.sectionLine}>{repairNote}</p> : null}
      <p className={styles.sectionLine}>{copy.databaseEdit.nothingLost}</p>

      <form onSubmit={(event) => void handleSubmit((values) => submit(values, undefined))(event)} noValidate>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="database-edit-route">
            {copy.databaseConnect.databaseLabel}
          </label>
          {/* Above the box, as every other hint on every other field is — and the box is read-only,
              which `.fieldControl:read-only` says by looking like one rather than by saying so. */}
          <p className={styles.fieldHint}>{copy.databaseEdit.newSource}</p>
          <input id="database-edit-route" type="text" className={styles.fieldControl} value={connection.account_label ?? ""} readOnly />
        </div>

        <KeyField
          id="database-edit-password"
          install={install}
          registration={register("password")}
          missing={false}
          hint={copy.databaseEdit.keep}
        />
        {tunnelled ? (
          <DatabaseTextField
            id="database-edit-ssh-user"
            label={copy.databaseConnect.sshUserLabel}
            hint={copy.databaseEdit.keep}
            registration={register("sshUser")}
            missing={false}
          />
        ) : null}

        <div className={styles.sectionActions}>
          <Button tone="ghost" type="button" aria-expanded={changeTls} onClick={toggleTls}>
            {copy.databaseEdit.changeTls}
          </Button>
        </div>
        {changeTls ? (
          <DatabaseTlsSection
            mode={watch("tlsMode")}
            tunnelled={tunnelled}
            modeRegistration={register("tlsMode", { validate: (mode) => mode !== "off" || tunnelled })}
            caRegistration={register("ca", { validate: (ca, values) => caProblem(values.tlsMode, ca, values.customCa) ?? true })}
            customCa={watch("customCa")}
            customCaRegistration={register("customCa", { onChange: () => clearErrors("ca") })}
            onCaFile={(ca, error) => {
              setValue("ca", ca);
              if (error !== undefined) setError("ca", { message: error });
              else clearErrors("ca");
            }}
            caError={errors.ca?.message}
          />
        ) : null}

        <div className={styles.sectionActions}>
          <Button tone={broken ? "primary" : "secondary"} type="submit" disabled={save.isPending || disconnecting}>
            {save.isPending ? copy.sourceConnect.connecting : copy.databaseEdit.save}
          </Button>
        </div>

        {question.hostKey === null ? null : (
          <HostKeyQuestion
            hostKey={question.hostKey}
            pending={save.isPending}
            onTrust={() => {
              const fingerprint = question.hostKey?.fingerprint;
              void handleSubmit((values) => submit(values, fingerprint))();
            }}
          />
        )}
        {failure === null ? null : reason === null ? (
          <InlineFailure error={failure.error} />
        ) : (
          <p className={styles.fieldError} role="alert">
            {copy.databaseConnect.refused(reason, failure.sent)}
          </p>
        )}
      </form>
    </Panel>
  );
}

/**
 * **`Reconnect` — replacing the Credential in place, keeping the identity, the choices and the
 * files**.
 *
 * ⚠ **It is rendered on `needs_reconnect` and on no other state, and that is a requirement rather
 * than a tidiness**:
 *
 * - **Not on `active`.** Every authorization spends one of Google's hundred refresh grants per
 *   Google Account, and reaching the ceiling *"invalidates the oldest refresh token without
 *   warning"* — so a general *repair* button is one a person presses weekly and which silently
 *   evicts their own other Sources. There is no revoke-and-replace mitigation available either:
 *   Google's revocation is project-wide, so revoking the superseded grant would take the other four
 *   Google Connections with it (item 6, reached from the other side).
 *
 * Like the first connect, the server mints the URL and **the browser travels** — a `302` followed by
 * `fetch` would hand this app Google's consent HTML as a response body.
 */
/** The two fields' own local values — the reconnect form asks for nothing else. */
interface OwnOauthClientValues {
  clientId: string;
  clientSecret: string;
}

function ReconnectSource({
  sourceId,
  needsOwnOauthClient,
  repairNote,
}: {
  readonly sourceId: string;
  readonly repairNote: string | null;
  /**
   * **Whether this reconnect must paste a client again**.
   * Reconnect never carries the old pair over, so this is exactly `source.needs_own_oauth_client`
   * for the Connection's Source — the server refuses the write either way it is wrong.
   */
  readonly needsOwnOauthClient: boolean;
}) {
  const boundView = useQuery(connectionConfigQueryOptions(sourceId));
  const reauthorize = useReauthorizeConnection(sourceId);
  const [failure, setFailure] = useState<unknown>(null);
  // Held busy after the write succeeds, because the browser is on its way out: a control back at
  // rest invites a second click, and a second authorization is a second token against the ceiling.
  const [leaving, setLeaving] = useState(false);

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<OwnOauthClientValues>({ defaultValues: { clientId: "", clientSecret: "" } });

  async function reconnect(values: OwnOauthClientValues) {
    setFailure(null);
    try {
      const { authorize_url } = await reauthorize.mutateAsync(
        needsOwnOauthClient
          ? { oauth_client: { client_id: values.clientId, client_secret: values.clientSecret } }
          : undefined,
      );
      setLeaving(true);
      globalThis.location.assign(authorize_url);
    } catch (error) {
      setFailure(error);
    }
  }

  const pending = reauthorize.isPending || leaving;

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.sourceDetail.reconnectTitle}</h2>
      {/* What broke, what fixes it, and what does *not* happen — the last is the one people get
          wrong, because reconnecting keeps the identity, the config and the files. */}
      <p className={styles.sectionLine}>{copy.sourceDetail.reconnectExplainer}</p>
      {repairNote === null ? null : <p className={styles.sectionLine}>{repairNote}</p>}
      {boundView.data?.oauth_destination ? <p className={styles.sectionLine}>{boundView.data.oauth_destination.origin}</p> : null}

      <form onSubmit={(event) => void handleSubmit(reconnect)(event)} noValidate>
        {/* Reconnect is always paste again — nothing of the old client is carried over. */}
        {needsOwnOauthClient ? (
          <OwnOauthClientFields
            idPrefix="reconnect"
            clientIdRegistration={register("clientId", { required: true })}
            clientSecretRegistration={register("clientSecret", { required: true })}
            clientIdMissing={errors.clientId !== undefined}
            clientSecretMissing={errors.clientSecret !== undefined}
          />
        ) : null}

        <div className={styles.sectionActions}>
          <Button tone="primary" type="submit" disabled={pending}>
            {pending ? copy.sourceDetail.reconnecting : copy.sourceDetail.reconnect}
          </Button>
        </div>
      </form>

      {failure === null ? null : <ReconnectFailure failure={failure} />}
    </Panel>
  );
}

/** The connect path's own `409` reason. Same rule as the connect screen. */
function ReconnectFailure({ failure }: { readonly failure: unknown }) {
  const reason = isApiFailure(failure) ? failure.refusalReason() : null;
  if (reason === null) return <InlineFailure error={failure} />;

  return (
    <p className={styles.fieldError} role="alert">
      {copy.sourceConnect.refused(reason)}
    </p>
  );
}

/**
 * **What the Source asks the person to fix outside Moat8**  — Telegram's *the bot sees only commands in your groups* when privacy mode is
 * on.
 *
 * ⚠ **Every word is the server's.** The Connection view carries each notice with the plugin's title
 * and body, resolved when it was read, so this screen types no provider word and learns no notice key:
 * a Source that adds a notice is zero edits here. A notice carries no action — its fix is in the
 * provider's own settings, which the body names — and it is not a state: it is gone from the next read
 * that no longer raises it, so there is nothing to dismiss.
 *
 * The card's wire is a short closed list, and a notice belongs on the Source's own page only. The same
 * query `SourceSettings` reads, so an `active` page makes no second request for it. Nothing is drawn
 * while it loads or if it fails — the notice is advice, and the rest of the page does not wait on it.
 *
 * `role="status"`, like the setup notice: worth announcing, not an interruption. Nothing has failed.
 */
function SourceNotices({ sourceId }: { readonly sourceId: string }) {
  const view = useQuery(connectionConfigQueryOptions(sourceId));
  const notices: readonly ConnectionNoticeWire[] = view.data?.notices ?? [];
  return (
    <>
      {notices.map((notice) => (
        <Panel key={notice.key} role="status">
          <h2 className={styles.sectionTitle}>{notice.title}</h2>
          <p className={styles.sectionLine}>{notice.body}</p>
        </Panel>
      ))}
    </>
  );
}

/**
 * **The pairing panel, when this Source has one**. Keyed on
 * the catalog's served `pairing` words, joined on the source type — never on a Source's name — so a
 * Source that pairs is zero edits here. Nothing is drawn while the catalog loads or when it fails: the
 * Remove section already says a failed catalog, with its retry.
 */
function SourcePairing({ sourceId, sourceType, paused }: { readonly sourceId: string; readonly sourceType: string; readonly paused: boolean }) {
  const catalog = useQuery(catalogQueryOptions());
  const words = catalog.data ? pairingWordsOf(sourceType, catalog.data.sources) : null;
  return words === null ? null : <PairingPanel sourceId={sourceId} words={words} paused={paused} />;
}

/**
 * **The group list, when this Source has one**  — keyed on the
 * catalog's served `admissions` words, joined on the source type, as the pairing panel is. Nothing is
 * drawn while the catalog loads or when it fails.
 */
function SourceGroupList({ sourceId, sourceType }: { readonly sourceId: string; readonly sourceType: string }) {
  const catalog = useQuery(catalogQueryOptions());
  const words = catalog.data ? admissionWordsOf(sourceType, catalog.data.sources) : null;
  return words === null ? null : <GroupList sourceId={sourceId} words={words} />;
}

/** The same three facts the card carries, and no more of them. */
function WhatThisIs({ connection }: { readonly connection: DashboardConnectionWire }) {
  const readLine = readLineFor(connection);
  const line = readLineSentence(readLine, connection.source_name);
  const coverage = coverageLine(connection);
  const archive = archiveStateLine(connection.archive_status);

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.sourceDetail.whatItIs}</h2>
      <div className={styles.badgeRow}>
        <Badge tone={stateTone(connection.state, connection.tariff_paused)}>{copy.sources.stateWord(connection.state, connection.tariff_paused)}</Badge>
      </div>
      {connection.tariff_paused ? <p className={styles.sectionLine}><strong>{copy.quotaSelection.paused}</strong> {copy.quotaSelection.kept}</p> : <p className={styles.sectionLine}>{line}</p>}
      {readLine.kind === "reading" && !connection.tariff_paused ? (
        <>
          <div className={styles.sectionProgress}>
            <ProgressBar fraction={readingBar(readLine).fraction} label={line} />
          </div>
          <p className={styles.sectionMoved}>{copy.sources.readingMoved(relativeTime(readLine.movedAt))}</p>
        </>
      ) : null}
      {/* Once, here, for the card's own reason — and this screen is where the horizon that produced
          the second date is edited, two panels down. */}
      {coverage === null ? null : <p className={styles.sectionCoverage}>{coverage}</p>}
      {archive === null ? null : <p className={styles.sectionCoverage}>{archive}</p>}
      <p className={styles.sectionFacts}>{fileCountLine(connection.file_count)}</p>
    </Panel>
  );
}

/**
 * **The Remove section's sentence and the dialog's two, for what this Source is**.
 *
 * The first sentence of each is true of every Source and always said. What follows it depends on the
 * catalog: the generic clauses for a Source that can be read again, the served `disconnect_note` in
 * their place for one that cannot. A Source the catalog does not list — one this build no longer has —
 * gets neither, since neither can be backed, and still has to be removable. The footnote keeps *this
 * cannot be undone* in every case.
 */
function disconnectSentences(wording: DisconnectWording): {
  readonly explainer: string;
  readonly description: string;
  readonly footnote: string;
} {
  const { removeFiles, removeAccount, confirm } = copy.sourceDetail;
  switch (wording.kind) {
    case "rereadable": {
      // In the dialog, after the generic clauses, which are both true of
      // a database. Our key's comment names this site's host, which the page reads from its own address.
      const leftBehind = wording.databaseLogin ? ` ${confirm.databaseLogin(globalThis.location.host)}` : "";
      return {
        explainer: `${removeFiles} ${removeAccount}`,
        description: `${confirm.files} ${confirm.account}${leftBehind}`,
        footnote: `${confirm.final} ${confirm.readAgain}`,
      };
    }
    case "note":
      return {
        explainer: `${removeFiles} ${wording.note}`,
        description: `${confirm.files} ${wording.note}`,
        footnote: confirm.final,
      };
    case "unlisted":
      return { explainer: removeFiles, description: confirm.files, footnote: confirm.final };
    default: {
      const unhandled: never = wording;
      return unhandled;
    }
  }
}

function RemoveThisSource({ sourceId, sourceType }: { readonly sourceId: string; readonly sourceType: string }) {
  const stepUp = useStepUp();
  const navigate = useNavigate();
  const disconnect = useDisconnectConnection(sourceId);
  // ⚠ The dialog's words depend on the catalog — for a Source that cannot be read again they are the
  // only warning that the archive dies with it  — so *Disconnect* waits
  // for them: disabled while the catalog loads, and a failure shown with a retry, as `RepairPanel`
  // does. The same cached query that panel reads.
  const catalog = useQuery(catalogQueryOptions());
  const sentences = catalog.data ? disconnectSentences(disconnectWordingOf(sourceType, catalog.data.sources)) : undefined;
  // The other writes that can end or repair this Connection — a key's replacement, a database login's
  // edit; neither is offered while the other is in flight.
  const replacing =
    useIsMutating({ mutationKey: reconnectWithTokenMutationKey(sourceId) }) +
      useIsMutating({ mutationKey: editDatabaseMutationKey(sourceId) }) >
    0;

  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  useEffect(() => {
    // Back from Google, in the middle of this. Put them in front of the decision again — and only
    // that. Consumed on the first `true`, so a re-render does not re-open what it re-opened.
    if (stepUp.claimResumed("disconnect-connection")) setConfirming(true);
  }, [stepUp]);

  async function confirm() {
    setFailure(null);
    try {
      await disconnect.mutateAsync();
      // The card is gone — `disconnected` has none — so there is nothing left at this
      // address to look at. `replace` so Back does not land on a screen for a Source that is gone.
      await navigate({ to: "/", replace: true });
    } catch (error) {
      // Not a failure: the refusal means Google will ask again, and the person comes back here.
      if (!stepUp.offer(error, "disconnect-connection")) setFailure(error);
    }
  }

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.sourceDetail.removeTitle}</h2>
      <p className={styles.sectionLine}>{sentences?.explainer ?? copy.sourceDetail.removeFiles}</p>
      {catalog.isError ? <ScreenFailure error={catalog.error} onRetry={() => void catalog.refetch()} /> : null}

      <div className={styles.sectionActions}>
        <Button
          tone="danger"
          disabled={disconnect.isPending || replacing || sentences === undefined}
          onClick={() => setConfirming(true)}
        >
          {disconnect.isPending ? copy.sourceDetail.disconnecting : copy.sourceDetail.disconnect}
        </Button>
      </div>

      {/* At the control, and the control is back at rest above it. */}
      {failure === null ? null : <InlineFailure error={failure} />}

      <ConfirmDialog
        // Also after a step-up resume, which asks to re-open it: never before its words are known.
        open={confirming && sentences !== undefined}
        onOpenChange={setConfirming}
        title={copy.sourceDetail.confirm.title}
        description={sentences?.description ?? ""}
        cancelLabel={copy.sourceDetail.confirm.cancel}
        confirmLabel={copy.sourceDetail.confirm.confirm}
        confirmTone="danger"
        onConfirm={() => void confirm()}
      >
        <p className={styles.dialogFootnote}>{sentences?.footnote}</p>
      </ConfirmDialog>
    </Panel>
  );
}
