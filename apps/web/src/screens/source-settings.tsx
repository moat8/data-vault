import { archiveStateLine } from "../dashboard/connection-line.js";
import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { rereadHistoryRefusalDetailsSchema, type ArchiveStatusWire, type ConnectionWire } from "@moat8/contract";
import { isApiFailure } from "../api/api-failure.js";
import { copy } from "../copy.js";
import { type ConfigField, configFormOf } from "../dashboard/config-form.js";
import { catalogQueryOptions, connectionQueryOptions, connectionConfigQueryOptions, useRereadHistory, useUpdateConnectionConfig } from "../dashboard/queries.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { ConfirmDialog } from "../ui/Dialog.js";
import { InlineFailure } from "../ui/Failure.js";
import { Skeleton } from "../ui/Skeleton.js";
import styles from "./screens.module.css";

/**
 * **A Source's own settings, after connecting — and the one write in this app that is refused until
 * it is confirmed**.
 *
 * ## Generated, exactly as the connect form is
 *
 * The fields come from the Source's `config_schema` through `configFormOf`, which is the same
 * reduction the connect screen draws. Nothing here knows what any particular setting *means*. a
 * plugin's `.describe()` is the hint a person reads, its `title` is the label, and this screen
 * learns no Source's vocabulary.
 *
 * A property the reduction deliberately leaves out — a browse-tree `selection` — is not lost: the
 * whole stored document is sent back with the form's values over the top, so a key this screen has
 * never heard of survives the round trip. `PUT` and not `PATCH`, for the same reason it is a `PUT`
 * on the panel next door.
 *
 * ## ⚠⚠ The narrowing confirmation, and who authors the sentence in it
 *
 * A write that shortens how far back a Source reaches is refused
 * `409 horizon_narrowing_requires_confirmation` **before the write**, so nothing has changed when
 * this screen puts the question. The body of that question is the **server's** own sentence,
 * rendered verbatim from the refusal's declared field — this screen never writes it. One author,
 * and it is the route, because the route is what enforces the deletion; a second wording is a second
 * warning about the same irreversible thing, and the wording is what a confirmation actually
 * protects.
 *
 * Two buttons and no third, and the destructive one is not the default: `ConfirmDialog` is Radix's
 * alert variant, which moves initial focus to the cancelling action and does not close on an
 * outside click.
 */
export function SourceSettings({ sourceId, archiveStatus }: { readonly sourceId: string; readonly archiveStatus?: ArchiveStatusWire }) {
  const config = useQuery(connectionConfigQueryOptions(sourceId));
  const catalog = useQuery(catalogQueryOptions());
  const detail = useQuery(connectionQueryOptions(sourceId));
  const view = config.data;
  const schema = catalog.data?.sources.find((source) => source.source_type === view?.source_type)?.config_schema;

  // ⚠ **Nothing at all while either document is missing, and a failed one is *not* reported here.**
  // This panel and the picker beside it read the **same** query, so a `/config` that failed would
  // otherwise put two identical failures on one screen for one request. The picker is the reporter,
  // because it is the panel that is rendered for every Source. A skeleton while it is genuinely
  // pending, still nothing once either query has settled into an error.
  //
  // ⚠ **Gated on the two reads answering, not on `schema` existing.** `schema` is also `undefined`
  // once both have resolved and the catalog simply has no entry for this Source's type — a shape
  // that will never arrive, not a wait — and testing it here would pulse the skeleton forever.
  if (view === undefined || catalog.data === undefined) {
    return config.isError || catalog.isError ? null : (
      <Panel>
        <Skeleton rows={3} />
      </Panel>
    );
  }
  if (schema === undefined) return null;

  const form = configFormOf(schema);
  // A Source whose settings are entirely defaulted or entirely picked from a tree has nothing to
  // draw here, and an empty panel would read as a screen that failed to load.
  if (form.kind === "renderable" && form.fields.length === 0) return null;

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.sourceDetail.settingsTitle}</h2>
      {view.oauth_destination ? <p className={styles.sectionLine}>{view.oauth_destination.origin}{view.oauth_destination.region ? ` · ${view.oauth_destination.region} / ${view.oauth_destination.environment}` : ""}</p> : null}
      {form.kind === "unrenderable" ? (
        // The connect screen's rule, applied to the same document: one honest sentence and no
        // control, rather than a widget invented in a hurry for a shape nobody declared.
        <p className={styles.sectionLine}>{copy.sourceDetail.settingsUnrenderable}</p>
      ) : (
        // Keyed by the served document, so a refetch that genuinely changed the stored config
        // restarts the editor rather than leaving somebody editing a version that is no longer what
        // is saved. The same rule the selection panel keeps, for the same reason.
        <SettingsForm key={view.updated_at} sourceId={sourceId} view={view} fields={view.oauth_destination?.region ? form.fields.filter((field) => field.name !== "region" && field.name !== "environment") : form.fields} />
      )}
      <HistoryAction sourceId={sourceId} status={archiveStatus ?? detail.data?.connection.archive_status} />
    </Panel>
  );
}

export function HistoryAction({ sourceId, status }: { readonly sourceId: string; readonly status: ArchiveStatusWire | undefined }) {
  const reread = useRereadHistory(sourceId);
  const requestId = useRef<string | undefined>(undefined);
  const [failure, setFailure] = useState<unknown>(null);
  if (status?.available !== true) return null;
  const line = archiveStateLine(status);
  const reason = isApiFailure(failure) ? rereadHistoryRefusalDetailsSchema.safeParse(failure.details) : null;
  const sentence = reason?.success ? copy.sourceDetail.history.refusals[reason.data.reason] : undefined;
  async function start() {
    setFailure(null);
    requestId.current ??= crypto.randomUUID();
    try {
      await reread.mutateAsync(requestId.current);
      requestId.current = undefined;
    } catch (error) {
      // A lost response may already have committed: keep this identity until a definitive answer.
      if (isApiFailure(error) && error.status < 500) requestId.current = undefined;
      setFailure(error);
    }
  }
  return <section className={styles.sectionFacts}>
    <p className={styles.sectionLine}>{copy.sourceDetail.history.description}</p>
    <Button disabled={reread.isPending || status.disabled_reason !== null} onClick={() => void start()}>
      {reread.isPending ? copy.sourceDetail.history.starting : copy.sourceDetail.history.title}
    </Button>
    {line ? <p className={styles.sectionFacts} aria-live="polite">{line}</p> : null}
    {status.disabled_reason === "inactive" ? <p>{copy.sourceDetail.history.inactive}</p> : null}
    {status.disabled_reason === "platform_access" ? <p>{copy.sourceDetail.history.suspended}</p> : null}
    {status.next_manual_at ? <p className={styles.sectionFacts}>{copy.sourceDetail.history.next(
      new Date(status.next_manual_at).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" }))}</p> : null}
    {failure === null ? null : <InlineFailure error={failure} sentence={sentence} />}
  </section>;
}

/** The value one field contributes to the configuration document. The union is `ConfigField`'s. */
type FieldValue = string | number | boolean;

/**
 * ⚠⚠ **The served config bag's keys are not the property names in the schema served beside it**, and
 * this is what reconciles the two.
 *
 * The Dashboard API's response edge snake-cases every key it walks and it walks into the plugin's
 * own `config` — so a Source whose config key is more than one word is served `horizon_days` while
 * its `config_schema` calls the same field `horizonDays`. No Source noticed until one had such a
 * key, because `selection` and `folder` are single words. The round trip is symmetric, so a document
 * sent straight back is unharmed; what breaks is exactly this — *reading a value by the name the
 * form knows it by*.
 *
 * Matched on a normal form (lowercase, underscores dropped) rather than by re-implementing the
 * server's own case rule, because a second spelling of that rule in a second language is a thing
 * that drifts. The property names come from the schema, so a collision would need one plugin to
 * declare two fields differing only in case and punctuation.
 */
function normalKey(key: string): string {
  return key.toLowerCase().replaceAll("_", "");
}

function storedValueOf(name: string, config: Readonly<Record<string, unknown>>): unknown {
  if (name in config) return config[name];
  return Object.entries(config).find(([key]) => normalKey(key) === normalKey(name))?.[1];
}

/**
 * The stored value for a field, or the schema's default when the Connection has never held one.
 *
 * It reads the *stored* document rather than the schema's `default` first, because a form seeded
 * from defaults is a form that silently resets whatever the person set last time they were here.
 */
function initialValueOf(field: ConfigField, config: Readonly<Record<string, unknown>>): FieldValue {
  const stored = storedValueOf(field.name, config);
  if (field.kind === "boolean") return typeof stored === "boolean" ? stored : field.initial;
  if (field.kind === "number") return typeof stored === "number" ? stored : field.initial;
  if (field.kind === "enum") return typeof stored === "string" && field.options.includes(stored) ? stored : field.initial;
  return typeof stored === "string" ? stored : field.initial;
}

function SettingsForm({
  sourceId,
  view,
  fields,
}: {
  readonly sourceId: string;
  readonly view: ConnectionWire;
  readonly fields: readonly ConfigField[];
}) {
  const save = useUpdateConnectionConfig(sourceId);

  const [values, setValues] = useState<Readonly<Record<string, FieldValue>>>(() =>
    Object.fromEntries(fields.map((field) => [field.name, initialValueOf(field, view.config)])),
  );
  const [failure, setFailure] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  /**
   * The server's own warning, held while the question is on screen. `null` is *no question asked*,
   * which is also what closing the dialog restores — a confirmation that survived being dismissed
   * would re-open on the next unrelated save.
   */
  const [narrowing, setNarrowing] = useState<string | null>(null);

  function change(name: string, value: FieldValue) {
    setSaved(false);
    setValues((current) => ({ ...current, [name]: value }));
  }

  async function write(confirmNarrowing: boolean) {
    setFailure(null);
    setSaved(false);
    try {
      // **The whole document**, with the form's values over the top — including keys this screen has
      // never heard of, which a partial write would silently lose. The served keys of the fields
      // this form *does* own are dropped first, so a wire spelling and a schema spelling of one
      // field never travel together and the request cannot depend on which of the two arrives last.
      const owned = new Set(fields.map((field) => normalKey(field.name)));
      const untouched = Object.fromEntries(
        Object.entries(view.config).filter(([key]) => !owned.has(normalKey(key))),
      );
      await save.mutateAsync({ config: { ...untouched, ...values }, confirmNarrowing });
      setNarrowing(null);
      setSaved(true);
    } catch (error) {
      // ⚠ The refusal is not a failure to report: nothing was written, and the person is being asked
      // a question they can answer. `narrowingWarning()` is `null` for everything else, and
      // everything else is an ordinary inline failure at the control.
      const warning = isApiFailure(error) ? error.narrowingWarning() : null;
      if (warning === null) setFailure(error);
      else setNarrowing(warning);
    }
  }

  return (
    <>
      <p className={styles.sectionLine}>{copy.sourceDetail.settingsLede}</p>

      {fields.map((field) => {
        // The hint is the plugin's own `.describe()`, carried through the generated document
        // untouched — which is how a Source explains a setting without this app learning it.
        const hint = field.hint === undefined ? null : <p className={styles.fieldHint}>{field.hint}</p>;
        return (
          <div key={field.name} className={styles.field}>
            {/* A boolean's checkbox and its own label sit on one line, the hint under them — a lone
                checkbox under a heading reads as a broken control. */}
            {field.kind === "boolean" ? (
              <>
                <label className={styles.fieldCheckField} htmlFor={`setting-${field.name}`}>
                  <SettingControl field={field} value={values[field.name]} onChange={change} />
                  {field.label}
                </label>
                {hint}
              </>
            ) : (
              <>
                <label className={styles.fieldLabel} htmlFor={`setting-${field.name}`}>
                  {field.label}
                </label>
                {hint}
                <SettingControl field={field} value={values[field.name]} onChange={change} />
              </>
            )}
          </div>
        );
      })}

      <div className={styles.sectionActions}>
        <Button tone="primary" disabled={save.isPending} onClick={() => void write(false)}>
          {save.isPending ? copy.sourceDetail.settingsSaving : copy.sourceDetail.settingsSave}
        </Button>
      </div>

      {saved ? <p className={styles.sectionFacts}>{copy.sourceDetail.settingsSaved}</p> : null}
      {failure === null ? null : <InlineFailure error={failure} />}

      {/* ⚠⚠ `description` is the **server's** sentence and this file authors none of it. The heading
          and the two labels are ours; there is no third button, and the destructive one is not the
          default. */}
      <ConfirmDialog
        open={narrowing !== null}
        onOpenChange={(open) => {
          if (!open) setNarrowing(null);
        }}
        title={copy.sourceDetail.narrowing.title}
        description={narrowing ?? ""}
        cancelLabel={copy.sourceDetail.narrowing.cancel}
        confirmLabel={copy.sourceDetail.narrowing.confirm}
        confirmTone="danger"
        onConfirm={() => void write(true)}
      />
    </>
  );
}

/**
 * The four controls `config-form.ts`'s closed vocabulary allows, and there is no fifth — the
 * reduction already refused anything outside it, so this is total by construction.
 *
 * Controlled rather than registered with a form library, unlike the connect screen's: this form's
 * initial values come from a *served document* rather than from the schema's defaults, and there is
 * exactly one write, so the value in the box is the value that will be sent with nothing in between.
 */
function SettingControl({
  field,
  value,
  onChange,
}: {
  readonly field: ConfigField;
  readonly value: FieldValue | undefined;
  readonly onChange: (name: string, value: FieldValue) => void;
}) {
  const id = `setting-${field.name}`;

  if (field.kind === "enum") {
    return (
      <select
        id={id}
        className={styles.fieldControl}
        value={String(value ?? field.initial)}
        onChange={(event) => onChange(field.name, event.target.value)}
      >
        {field.options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    );
  }

  if (field.kind === "boolean") {
    return (
      <input
        id={id}
        type="checkbox"
        className={styles.fieldCheckbox}
        checked={value === true}
        onChange={(event) => onChange(field.name, event.target.checked)}
      />
    );
  }

  if (field.kind === "number") {
    return (
      <input
        id={id}
        type="number"
        className={styles.fieldControl}
        value={typeof value === "number" && Number.isFinite(value) ? String(value) : ""}
        // An empty box is `NaN` rather than `0`: zero is a value a plugin's own schema may well
        // accept, and turning *I cleared this* into *I meant zero* is how a horizon becomes one.
        onChange={(event) => onChange(field.name, event.target.valueAsNumber)}
      />
    );
  }

  return (
    <input
      id={id}
      type="text"
      className={styles.fieldControl}
      autoComplete="off"
      value={String(value ?? "")}
      onChange={(event) => onChange(field.name, event.target.value)}
    />
  );
}
