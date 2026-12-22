import { useRef, useState, type ClipboardEvent } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useForm, type UseFormRegisterReturn } from "react-hook-form";
import {
  MAX_OAUTH_CLIENT_FIELD_LENGTH,
  POSTGRES_DEFAULT_PORT,
  SSH_DEFAULT_PORT,
  type CatalogSourceWire,
  type DatabaseTlsModeWire,
  type SourceInstallGuideWire,
  type SourceInstallStepWire,
  MAX_CONNECTION_NAME_LENGTH,
  MAX_INSTANCE_ADDRESS_LENGTH,
} from "@moat8/contract";
import { isApiFailure } from "../api/api-failure.js";
import { type DatabaseLoginSent, copy } from "../copy.js";
import { nextFreeName } from "../dashboard/catalog.js";
import { configFormOf, type ConfigField } from "../dashboard/config-form.js";
import { readConnectionString } from "../dashboard/connection-string.js";
import {
  catalogQueryOptions,
  connectionsQueryOptions,
  useConnectDatabase,
  useConnectWithToken,
  useCreateConnection,
  useEnsureVaultSshKey,
} from "../dashboard/queries.js";
import { NotFoundScreen } from "../routes/not-found.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { CopyButton } from "../ui/CopyButton.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { PageHeader } from "../ui/PageHeader.js";
import { Skeleton, SkeletonDot } from "../ui/Skeleton.js";
import { BastionGuide, DatabaseTextField, HostKeyQuestion, useHostKeyQuestion } from "./database-bastion.js";
import { DatabaseTlsSection, caProblem, caToSend } from "./database-tls.js";
import { KeyField, PasteFailure, ProviderText, TakeoverQuestion, useTakeoverQuestion } from "./paste-key.js";
import { useSourceLimit } from "./source-limit.js";
import { VaultLine } from "./vault-line.js";
import styles from "./screens.module.css";

/**
 * **`/sources/new/:sourceType` — the form and the consent, on one screen**.
 *
 * ⚠ **Two paths land here and the branch is `connect_via`**. Everything below describes the `oauth_redirect` one — a form, a sentence and a button, and
 * the browser leaves for a consent screen. `pasted_token` is `PasteConnectPanel` at the foot of this
 * file: no redirect, no consent screen, no step-up, and three of the rulings
 * below reversed for it with an argument each. Neither path names an AuthKind.
 *
 * ⚠ **There is no separate `/consent` route. and both ways of
 * doing that are refused here: in the URL is where secrets must not go. and in memory is state with
 * no address. For Drive the difference is invisible —
 * its `config_schema` has no required field, so the form asks for nothing and this screen is one
 * sentence and one button.
 *
 * ## Leaving is a **browser navigation**, and that is a contract, not a style
 *
 * `POST /api/dashboard/connections` answers `{connection_id, authorize_url}` and **does not redirect**: the caller is an XHR, so a `302` would be followed by `fetch` and would hand this
 * app Google's consent HTML as a response body. The browser therefore travels itself —
 * `globalThis.location.assign(authorize_url)` — which is the same move `session/step-up.tsx` makes
 * for the same reason, and the reason `dashboard/queries.ts` is scanned for the word `location`.
 *
 * **The Connection row exists before the person leaves**, in `connecting`. That is what gives the
 * callback somewhere to land, and it is why a refusal at the provider still has a screen to land on.
 *
 * ## What is *not* asked for
 *
 * A name — **when the catalog row says `account_nameless: false`**, which is every Source but two.
 * Then nothing is sent, the card's first line is the Source's type and siblings are told apart by
 * `account_label`, and asking somebody to name a thing they have just picked from a list
 * is a field with no reader. **When it is `true`** — Fathom's account is a bare user id and tl;dv's a
 * fingerprint of the key, and neither provider names it — the typed name is the only thing that tells
 * two Connections apart, so the form asks for it, prefilled `<Source name> N`. It is never renamed afterwards.
 *
 * And the folders: browsing needs a live Credential, so it happens **after** connecting, on
 * `/sources/:id`. An empty selection means the whole corpus, so connecting Drive
 * genuinely asks for nothing.
 */
export function SourceConnectScreen({ sourceType }: { readonly sourceType: string }) {
  const catalog = useQuery(catalogQueryOptions());
  const connections = useQuery({ ...connectionsQueryOptions(), refetchInterval: false });
  const sourceLimit = useSourceLimit(connections.data?.plan);
  const sources = catalog.data?.sources;
  const source = sources?.find((each) => each.source_type === sourceType);

  if (sources === undefined) {
    return catalog.isError ? (
      <>
        <PageHeader title={copy.sourceNew.title} />
        <ScreenFailure error={catalog.error} onRetry={() => void catalog.refetch()} />
      </>
    ) : (
      <Panel>
        <Skeleton rows={5} />
      </Panel>
    );
  }

  // An address naming a Source this build does not serve — a typo, an old bookmark, a Source
  // unregistered since. The app's own 404 rather than an invented sentence.
  if (source === undefined) return <NotFoundScreen />;

  return (
    <>
      <p className={styles.sectionLine}>
        <Link to="/sources/new" className="link">
          {copy.sourceConnect.back}
        </Link>
      </p>
      <PageHeader
        eyebrow={source.experimental ? copy.sourceNew.experimentalTag : undefined}
        title={copy.sourceConnect.title(source.display_name)}
        lede={source.blurb}
      />
      {/*
 * ⚠ **The branch is `connect_via` and never the AuthKind name**:
 *           a three-member enum derived by one server-side function, so the AuthKind vocabulary stays on
 *           the server and adding a Source is no edit here. `apps/web/test/catalog-connect-via.test.ts`
 *           pins that this file names none of them.
 */}
      {connections.data === undefined && connections.isError ? (
        <ScreenFailure error={connections.error} onRetry={() => void connections.refetch()} />
      ) : sourceLimit.error ? (
        <ScreenFailure error={sourceLimit.error} onRetry={() => void sourceLimit.refetch()} />
      ) : sourceLimit.pending ? (
        <Panel><Skeleton rows={5} /></Panel>
      ) : sourceLimit.limit !== null && connections.data ? (
        <VaultLine line={connections.data.vault.line} plan={connections.data.plan} />
      ) : source.connect_via === "pasted_token" ? (
        <PasteConnectPanel source={source} />
      ) : source.connect_via === "direct_connection" ? (
        <DatabaseConnectPanel source={source} />
      ) : (
        <ConnectPanel source={source} />
      )}
    </>
  );
}

function ConnectPanel({ source }: { readonly source: CatalogSourceWire }) {
  const form = configFormOf(source.config_schema);
  const { initialName, waiting } = usePrefilledName(source);

  const formPanel = (
    <Panel>
      {/*
 * The same fact `/account` and
 *           the catalog card render. The unhappy branch is not softer.
 */}
      <p className={styles.sectionLine}>{source.read_only ? copy.sourceNew.readsOnly : copy.sourceNew.canWrite}</p>

      {form.kind === "unrenderable" ? (
        /**
         * **One honest sentence and no button**.
         *
         * The field vocabulary is closed, and a registered Source with a required setting outside it
         * cannot be filled in from here. Inventing a widget in a hurry is how a person submits
         * something the server then refuses. Nothing declares one today — this branch exists so that
         * the day one does, the screen says so instead of offering a form that cannot work.
         *
         *  It does not, today: the catalog serves
         * raw generated JSON Schema and the reduction happens here, so the failure lands on a screen
         * rather than on startup. `dashboard/config-form.ts` records that divergence in full.
         */
        <p className={styles.sectionLine}>{copy.sourceConnect.unrenderable}</p>
      ) : waiting ? null : (
        // A failed read of the Connections still draws the form: the prefill falls back to `N = 1`,
        // which the person can change, and a connect screen that cannot connect would be worse.
        <ConnectForm source={source} fields={form.fields} initialName={initialName} />
      )}
    </Panel>
  );

  // A shared app may also declare a guide. Only a person-owned app needs a redirect URL;
  // it is served per deployment, never embedded in the provider's instructions.
  if (!source.needs_own_oauth_client && source.install === null) return formPanel;

  return (
    <div className={styles.connectColumns}>
      <Panel>
        {source.install === null ? null : <InstallGuide install={source.install} />}
        {!source.needs_own_oauth_client || source.oauth_redirect_uri === null ? null : <RedirectUriField uri={source.oauth_redirect_uri} />}
      </Panel>
      {formPanel}
    </div>
  );
}

/** The redirect URI a person's own app registers, with a copy button — never typed, always served. */
function RedirectUriField({ uri }: { readonly uri: string }) {
  return (
    <div className={styles.field}>
      <p className={styles.fieldLabel}>{copy.sourceConnect.redirectUriLabel}</p>
      <p className={styles.fieldHint}>{copy.sourceConnect.redirectUriHint}</p>
      <div className={styles.copyBlock}>
        <pre className={`${styles.command} ${styles.commandBlock}`} aria-label={copy.sourceConnect.redirectUriLabel}>
          {uri}
        </pre>
        <span className={styles.copyBlockButton}>
          <CopyButton value={uri} label={copy.sourceConnect.copyBlock} />
        </span>
      </div>
    </div>
  );
}

/**
 * **The client ID and client secret, on either form that asks for them** — the connect screen and
 * `ReconnectSource` (`source-detail.tsx`), which never carries the old pair over. Takes bound registrations rather than a `register`
 * function, so it does not care which form's value type surrounds it.
 *
 * ⚠ **The secret is a `password` field, `autoComplete="off"`**, the same reasoning as `KeyField`:
 * nothing here for a password manager to have saved, and it is never echoed back by any response.
 */
export function OwnOauthClientFields({
  idPrefix,
  clientIdRegistration,
  clientSecretRegistration,
  clientIdMissing,
  clientSecretMissing,
}: {
  readonly idPrefix: string;
  readonly clientIdRegistration: UseFormRegisterReturn;
  readonly clientSecretRegistration: UseFormRegisterReturn;
  readonly clientIdMissing: boolean;
  readonly clientSecretMissing: boolean;
}) {
  return (
    <>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor={`${idPrefix}-client-id`}>
          {copy.sourceConnect.clientIdLabel}
        </label>
        <input
          id={`${idPrefix}-client-id`}
          type="text"
          className={styles.fieldControl}
          autoComplete="off"
          maxLength={MAX_OAUTH_CLIENT_FIELD_LENGTH}
          {...clientIdRegistration}
        />
        {clientIdMissing ? (
          <p className={styles.fieldError} role="alert">
            {copy.sourceConnect.fieldRequired}
          </p>
        ) : null}
      </div>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor={`${idPrefix}-client-secret`}>
          {copy.sourceConnect.clientSecretLabel}
        </label>
        <input
          id={`${idPrefix}-client-secret`}
          type="password"
          className={styles.fieldControl}
          autoComplete="off"
          maxLength={MAX_OAUTH_CLIENT_FIELD_LENGTH}
          {...clientSecretRegistration}
        />
        {clientSecretMissing ? (
          <p className={styles.fieldError} role="alert">
            {copy.sourceConnect.fieldRequired}
          </p>
        ) : null}
      </div>
    </>
  );
}

/** The value a field contributes to the configuration document. The union is `ConfigField`'s. */
type FieldValue = string | number | boolean;

/**
 * ⚠ **The one form field that is not configuration**, and the prefix is what keeps it apart from it.
 *
 * A plugin's `configSchema` supplies every other name on the paste form, and `config` is closed to
 * secrets at boot — so the key must never travel inside it. Building the request from `fields` alone
 * (rather than from the whole form document) is what makes that structural: this one is read by
 * name, and everything else is the config bag. Property names are identifiers, so nothing a plugin
 * can declare collides with it.
 */
const TOKEN_FIELD = "__token";

/**
 * The Connection's name on either connect form, for a Source whose account cannot name it. Kept out of `config` by the same prefix as
 * {@link TOKEN_FIELD}: it travels as `typed_name`, and the config bag is built from `fields` alone.
 */
const NAME_FIELD = "__name";

/**
 * The two halves of a person's own OAuth client, kept out of `config` by the same prefix as
 * {@link TOKEN_FIELD}: they travel as `oauth_client`, and
 * the config bag is built from `fields` alone.
 */
const CLIENT_ID_FIELD = "__clientId";
/**
 * The instance address, for a Source whose catalog row says `needs_instance_address`. Kept out of `config` by the same prefix: it travels as `instance_address`, beside the key.
 */
const ADDRESS_FIELD = "__address";
const CLIENT_SECRET_FIELD = "__clientSecret";

/**
 * **The name the connect form prefills, and whether the read it needs is still out**. Both panels
 * ask it, because both would otherwise ship two Connections with one title.
 *
 * The name is `null` for a Source whose catalog row says `account_nameless: false`: the server names
 * the Connection after the account, and asking somebody to name a thing they have just picked from a
 * list is a field with no reader. For the two Sources that declare `account_nameless: true` — Fathom's
 * account is a bare user id, tl;dv's a fingerprint of the key — the typed name is the only thing that
 * tells two Connections apart, so it is prefilled `<Source name> N` with the lowest free N. The
 * Connections list is read only when a name is asked for, so a Source that asks for no name makes no
 * request it would not read.
 */
function usePrefilledName(source: CatalogSourceWire): {
  readonly initialName: string | null;
  /** The read the prefill waits on is still out, so a form mounted now would carry the wrong default. */
  readonly waiting: boolean;
} {
  const asked = source.account_nameless;
  const connections = useQuery({ ...connectionsQueryOptions(), refetchInterval: false, enabled: asked });
  const vaultConnections = connections.data?.connections ?? [];

  return {
    initialName: asked
      ? nextFreeName(source.source_type, vaultConnections, (n) =>
          copy.sourceConnect.nameDefault(source.display_name, n),
        )
      : null,
    waiting: asked && connections.isPending,
  };
}

/**
 * **The Connection's name, on either connect form** — first, because it is the one thing on the form
 * the person will see again: it is the card's whole title, and for a Source whose files are filed
 * under it, part of every path. Required once trimmed; `maxLength` holds the contract's ceiling, so
 * the only way to be refused is to leave it blank.
 */
function NameField({
  id,
  registration,
  missing,
}: {
  readonly id: string;
  readonly registration: UseFormRegisterReturn;
  /** The form's own validation said the field is blank. Said at the field, not above it. */
  readonly missing: boolean;
}) {
  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {copy.sourceConnect.nameLabel}
      </label>
      <p className={styles.fieldHint}>{copy.sourceConnect.nameHint}</p>
      <input
        id={id}
        type="text"
        className={styles.fieldControl}
        autoComplete="off"
        maxLength={MAX_CONNECTION_NAME_LENGTH}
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

/** The rule the name and address fields register with: required once trimmed, and nothing else. */
const REQUIRED_TEXT_RULES = { validate: (value: FieldValue) => String(value).trim().length > 0 };

type PasteFormValues = Record<string, FieldValue>;

function ConnectForm({
  source,
  fields,
  initialName,
}: {
  readonly source: CatalogSourceWire;
  readonly fields: readonly ConfigField[];
  /** The prefilled name, or `null` when `account_nameless: false` and no name is asked for. */
  readonly initialName: string | null;
}) {
  const create = useCreateConnection();

  const [failure, setFailure] = useState<unknown>(null);
  /**
   * The button stays busy after a successful write, because the browser is on its way out. Without
   * it the control returns to rest during the assignment and invites a second click, which would be
   * a second Connection row and a second authorization against Google's hundred-token ceiling.
   */
  const [leaving, setLeaving] = useState(false);

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<Record<string, FieldValue>>({
    defaultValues: {
      ...Object.fromEntries(fields.map((field) => [field.name, field.initial])),
      ...(initialName === null ? {} : { [NAME_FIELD]: initialName }),
      ...(source.needs_instance_address ? { [ADDRESS_FIELD]: "" } : {}),
      ...(source.needs_own_oauth_client ? { [CLIENT_ID_FIELD]: "", [CLIENT_SECRET_FIELD]: "" } : {}),
    },
  });

  async function submit(values: Record<string, FieldValue>) {
    setFailure(null);
    try {
      // ⚠ **Only the fields the reduction produced.** A property it deliberately left out — Drive's
      // `selection`, which is picked from a browse tree after connecting — carries a `default`, so
      // omitting it produces a document the plugin's own schema accepts. Sending `undefined` for it
      // would not.
      const config = Object.fromEntries(fields.map((field) => [field.name, values[field.name]]));
      const created = await create.mutateAsync({
        source_type: source.source_type,
        // ⚠ Only when the field was shown. This used to send `source.display_name` — *the catalog's
        // own name for the Source type* — as the Connection's name, which is how a row came to hold
        // the string `Gmail`. The type is the card's first line, from the catalog; a row holds the
        // account's name or nothing.
        ...(initialName === null ? {} : { typed_name: String(values[NAME_FIELD]).trim() }),
        config,
        ...(source.needs_instance_address ? { instance_address: String(values[ADDRESS_FIELD]).trim() } : {}),
        // Only when the catalog asked for one: `#requireOwnClientWhereAsked` on the
        // server refuses either direction — sent where not asked, or missing where it is.
        ...(source.needs_own_oauth_client
          ? {
              oauth_client: {
                client_id: String(values[CLIENT_ID_FIELD]),
                client_secret: String(values[CLIENT_SECRET_FIELD]),
              },
            }
          : {}),
      });

      setLeaving(true);
      // **A browser navigation, never `fetch`** — see the header. This is the one line in the connect
      // path that leaves the app, and it lives on a screen precisely so the data layer cannot.
      globalThis.location.assign(created.authorize_url);
    } catch (error) {
      setFailure(error);
    }
  }

  const pending = create.isPending || leaving;

  return (
    <form onSubmit={(event) => void handleSubmit(submit)(event)} noValidate>
      {initialName === null ? null : (
        <NameField
          id={`connect-${NAME_FIELD}`}
          registration={register(NAME_FIELD, REQUIRED_TEXT_RULES)}
          missing={errors[NAME_FIELD] !== undefined}
        />
      )}

      {fields.map((field) => (
        <GeneratedField key={field.name} field={field} register={register} invalid={errors[field.name] !== undefined} />
      ))}

      {source.needs_instance_address ? (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={`oauth-${ADDRESS_FIELD}`}>
            {copy.sourceConnect.addressLabel}
          </label>
          <p className={styles.fieldHint}>{copy.sourceConnect.addressHint}</p>
          <input
            id={`oauth-${ADDRESS_FIELD}`}
            type="url"
            className={styles.fieldControl}
            autoComplete="off"
            maxLength={MAX_INSTANCE_ADDRESS_LENGTH}
            {...register(ADDRESS_FIELD, REQUIRED_TEXT_RULES)}
          />
          {errors[ADDRESS_FIELD] === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {copy.sourceConnect.fieldRequired}
            </p>
          )}
        </div>
      ) : null}

      {/*
 * Last, as the paste form's key is: the settings above it are decided first, and a field
 *           below a password box does not get read.
 */}
      {source.needs_own_oauth_client ? (
        <OwnOauthClientFields
          idPrefix="connect"
          clientIdRegistration={register(CLIENT_ID_FIELD, { required: true })}
          clientSecretRegistration={register(CLIENT_SECRET_FIELD, { required: true })}
          clientIdMissing={errors[CLIENT_ID_FIELD] !== undefined}
          clientSecretMissing={errors[CLIENT_SECRET_FIELD] !== undefined}
        />
      ) : null}

      {/* What happens next, before it happens. */}
      <p className={styles.sectionLine}>{copy.sourceConnect.whatHappens}</p>

      <div className={styles.sectionActions}>
        <Button tone="primary" type="submit" disabled={pending}>
          {pending ? copy.sourceConnect.submitting : copy.sourceConnect.submit}
        </Button>
      </div>

      {source.needs_own_oauth_client || source.connect_note === null ? null : (
        <div className={styles.field}>
          <p className={styles.fieldHint}>{source.connect_note.text}</p>
          <div className={styles.copyBlock}>
            <pre className={`${styles.command} ${styles.commandBlock}`}>{source.connect_note.copyable}</pre>
            <span className={styles.copyBlockButton}>
              <CopyButton value={source.connect_note.copyable} label={copy.sourceConnect.copyBlock} />
            </span>
          </div>
        </div>
      )}

      {failure === null ? null : <ConnectFailure failure={failure} />}
    </form>
  );
}

/**
 * One generated field, drawn the same way on both forms that draw one — the connect form and the
 * paste form. Two copies of this markup is two places for a label and a hint to drift apart.
 *
 * A boolean is the one kind whose label goes *beside* its control rather than above it: a lone
 * checkbox under a heading reads as a control that failed to render, and the SSH switch on the
 * database form already puts its words on the same line.
 */
function GeneratedField({
  field,
  register,
  invalid,
}: {
  readonly field: ConfigField;
  readonly register: ReturnType<typeof useForm<Record<string, FieldValue>>>["register"];
  readonly invalid: boolean;
}) {
  const id = `config-${field.name}`;
  const hint = field.hint === undefined ? null : <p className={styles.fieldHint}>{field.hint}</p>;

  return (
    <div className={styles.field}>
      {field.kind === "boolean" ? (
        <>
          <label className={styles.fieldCheckField} htmlFor={id}>
            <FieldControl field={field} register={register} />
            {field.label}
          </label>
          {hint}
        </>
      ) : (
        <>
          <label className={styles.fieldLabel} htmlFor={id}>
            {field.label}
          </label>
          {hint}
          <FieldControl field={field} register={register} />
        </>
      )}
      {/*
 * At the field, not above it.
 */}
      {invalid ? (
        <p className={styles.fieldError} role="alert">
          {copy.sourceConnect.fieldRequired}
        </p>
      ) : null}
    </div>
  );
}

/**
 * `config-form.ts` already
 * refused anything outside it, so this switch is total by construction.
 *
 * ⚠ **`secret` is written and unreachable.** No plugin declares a `writeOnly` string today; the
 * branch exists so the first API-key Source finds a password field rather than a plain one, and
 * inventing that Source's declaration is that Source's ticket rather than this one's.
 */
function FieldControl({
  field,
  register,
}: {
  readonly field: ConfigField;
  readonly register: ReturnType<typeof useForm<Record<string, FieldValue>>>["register"];
}) {
  const id = `config-${field.name}`;
  // ⚠ **The property name is used as react-hook-form's field path.** A JSON Schema property spelled
  // with a `.` would be read as a nested path; every plugin's property is an identifier today, and
  // the day one is not, this is the line that has to change.
  const name = field.name;
  const required = field.required;

  if (field.kind === "enum") {
    return (
      <select id={id} className={styles.fieldControl} {...register(name, { required })}>
        {field.options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    );
  }

  if (field.kind === "boolean") {
    // Never `required`: a checkbox a person must tick is a form that refuses `false`, which is a
    // legal value for a boolean setting.
    return <input id={id} type="checkbox" className={styles.fieldCheckbox} {...register(name)} />;
  }

  if (field.kind === "number") {
    return (
      <input
        id={id}
        type="number"
        className={styles.fieldControl}
        {...register(name, { required, valueAsNumber: true })}
      />
    );
  }

  // ⚠ **No password branch, because there is no `secret` field kind any more**. A
  // config property is never a credential: the server refuses a `writeOnly` or password-formatted
  // string at boot, and `config-form.ts` refuses to draw one. A Source whose person brings a
  // credential has a route of its own, and its field is not generated from `config_schema`.
  return (
    <input id={id} type="text" className={styles.fieldControl} autoComplete="off" {...register(name, { required })} />
  );
}

/**
 * **A refusal the connect path names.
 *
 * `refusalReason()` parses `details.reason` through the contract's own union or answers `null`, and
 * `null` falls to `InlineFailure` — including for a fourth member a newer server invents, which a
 * hand-written `details.reason as string` would have rendered as an unmapped code on screen.
 */
function ConnectFailure({ failure }: { readonly failure: unknown }) {
  const reason = isApiFailure(failure) ? failure.refusalReason() : null;
  if (reason === null) return <InlineFailure error={failure} />;

  return (
    <p className={styles.fieldError} role="alert">
      {copy.sourceConnect.refused(reason)}
    </p>
  );
}

/* ══ The paste path  ══════════════════════════════════════════════ */

/**
 * ⚠⚠ **A Source connected by pasting a key, on the same address as the one connected by leaving**.
 *
 * The install guide on one side, the form on the other, both drawn at once. There was a step-up card
 * in front of the form. the field was not drawn until the person had been back to Google. a Google round
 * trip in front of a paste, three minutes into a console this product does not own, was not worth
 * what it bought.
 *
 * ## It learns nothing about any provider
 *
 * Every provider word on this screen — the steps, the trap, the field labels and hints — is
 * `source.install`, served from the plugin. The branch above it is
 * `connect_via`, which is a three-member enum and not an AuthKind name. So a second Source connected
 * this way is a plugin edit and no edit here.
 *
 * `install` may be `null` on a `pasted_token` Source that declares no guide — the Fixture is one.
 * The form still draws, with the app's own generic labels: a Source whose key needs no instructions
 * is a Source with no instructions to render, not a Source that cannot be added.
 */
function PasteConnectPanel({ source }: { readonly source: CatalogSourceWire }) {
  const install = source.install;
  const form = configFormOf(source.config_schema);
  // The name prefill is the only reader here, so a readable Source asks for nothing. A form mounts
  // with its defaults, so the field waits for the read rather than changing under the cursor.
  const { initialName, waiting } = usePrefilledName(source);

  return (
    <div className={styles.connectColumns}>
      {install === null ? null : (
        <Panel>
          <InstallGuide install={install} />
        </Panel>
      )}

      <Panel>
        {/*
 * No read-only line here: the catalog card says it.
 */}
        {form.kind === "unrenderable" ? (
          <p className={styles.sectionLine}>{copy.sourceConnect.unrenderable}</p>
        ) : waiting ? null : (
          // A failed read of the Connections still draws the form: the prefill falls back to `N = 1`,
          // which the person can change, and a connect screen that cannot connect would be worse.
          <PasteForm source={source} install={install} fields={form.fields} initialName={initialName} />
        )}
      </Panel>
    </div>
  );
}

/**
 * **The install, rendered from the plugin's own words**.
 *
 * ⚠ **The steps are not compressed and this renderer cannot compress them**: it draws the list it is
 * given, in order, with a boxed warning under a step that carries one and a conditional aside under
 * a step that carries one. The prototype's ruling, which survives: *an admin who hits the failing
 * button on step three after being told the flow takes three clicks concludes the product is broken.*
 *
 * The prefilled-app link is drawn inside the step that says to open it, on the words that step's
 * `link` names — the place a person reading the list is when they need it.
 */
function InstallGuide({ install }: { readonly install: SourceInstallGuideWire }) {
  return (
    <>
      <h3 className={styles.sectionTitle}>{install.heading}</h3>
      <p className={styles.sectionLine}>{install.lede}</p>

      <ol className={styles.stepList}>
        {install.steps.map((step, index) => (
          <li key={index} className={styles.step}>
            <StepText step={step} href={install.app_url} />
            {step.copyable === null ? null : (
              <div className={styles.copyBlock}>
                {/* Pasted, not read: whitespace kept, selectable in one click, scrolls rather than wraps. */}
                <pre className={`${styles.command} ${styles.commandBlock}`}>{step.copyable}</pre>
                <span className={styles.copyBlockButton}>
                  <CopyButton value={step.copyable} label={copy.sourceConnect.copyBlock} />
                </span>
              </div>
            )}
            {step.warning === null ? null : (
              /* ⚠ The one failure in this flow that **looks like our fault and is not**, so it is a
                 box rather than a sentence: the error names permissions while the permissions are
                 visibly on the screen the person just read. The plugin says the mechanism out loud
                 and quotes the provider's error verbatim; this renders it whole. */
              <aside className={styles.stepWarning} role="note">
                {step.warning.title ? <p className={styles.stepWarningTitle}>{step.warning.title}</p> : null}
                <p className={styles.stepWarningBody}>{step.warning.body}</p>
              </aside>
            )}
            {step.note === null ? null : <StepNote note={step.note} />}
          </li>
        ))}
      </ol>
    </>
  );
}

/**
 * A step's sentence, with the words its `link` names drawn as the link. Plain text if they are absent,
 * or if the guide has no app to open.
 */
function StepText({ step, href }: { readonly step: SourceInstallStepWire; readonly href: string | null }) {
  const parts = step.text.split(/(^|\n\n)\*\*([^*]+\.)\*\*/);
  return (
    <p className={styles.stepText}>
      {parts.map((part, index) => index % 3 === 2 ? <b key={index}>{part}</b> : (
        <ProviderText
          key={index}
          text={part}
          link={step.link === null || href === null ? undefined : { words: step.link, href }}
        />
      ))}
    </p>
  );
}

/**
 * A conditional aside on one step, ending in something the person can copy.
 *
 * The copyable half is a `<textarea readonly>` rather than a copy **button**: the clipboard is not
 * available in every context this app runs in, and a button that silently does nothing is worse than
 * text somebody can select. `devices.tsx` takes the same position about the Setup code.
 */
function StepNote({ note }: { readonly note: SourceInstallStepWire["note"] }) {
  if (note === null) return null;
  return (
    <aside className={styles.stepNote}>
      <p className={styles.stepNoteText}><ProviderText text={note.text} /></p>
      {note.copyable === null ? null : <p className={styles.command}>{note.copyable}</p>}
    </aside>
  );
}

/**
 * **Phase B: the form, in the one order the arguments allow**.
 *
 * The Source's own settings, then the key, and each position is a ruling against a shipped default:
 *
 * - **A name is asked for only when the account cannot give one**. Where
 *   the account identity is an opaque provider code — a Slack team id — the server names the
 *   Connection after the account's readable name, which the same probe that checks the key already
 *   answers, and this form shows no field. Where the provider has no identity at all — tl;dv answers
 *   no `/me`, so the account is a fingerprint of the key — the name is the only thing that tells two
 *   Connections apart, so it is asked for, **first**, prefilled `<Source name> N`, and sent as the
 *   optional `typed_name`. It is never renamed afterwards.
 * - **The key is last**, inverting the prototype's autofocus-first layout: the settings above it have
 *   to be decided *before* connecting, and a field below a password box does not get read.
 * - **There is no *Test key* button.** The probe runs before any write, so *Connect* **is** the test.
 *
 * ⚠ **A refusal replaces the button's neighbourhood and leaves every field as it was.** Nothing was
 * written — the probe runs before the first insert — so there is no partial Connection to explain and
 * nothing to clean up; four of the five refusals are repaired by pasting a different key and one by
 * leaving.
 *
 * ⚠⚠ **One refusal is a question**: a provider delivering to another
 * service right now. The route's warning is drawn with *Connect anyway*, which re-sends this same form
 * with `confirm_webhook_takeover`, and *Cancel*. The confirmation is for the form it was asked about,
 * so changing any field withdraws the question.
 */
function PasteForm({
  source,
  install,
  fields,
  initialName,
}: {
  readonly source: CatalogSourceWire;
  readonly install: SourceInstallGuideWire | null;
  readonly fields: readonly ConfigField[];
  /** The prefilled name, or `null` when `account_nameless: false` and no name is asked for. */
  readonly initialName: string | null;
}) {
  const navigate = useNavigate();
  const connect = useConnectWithToken();
  const [failure, setFailure] = useState<unknown>(null);

  const {
    register,
    handleSubmit,
    watch,
    formState: { errors },
  } = useForm<PasteFormValues>({
    defaultValues: {
      ...Object.fromEntries(fields.map((field) => [field.name, field.initial])),
      ...(initialName === null ? {} : { [NAME_FIELD]: initialName }),
      ...(source.needs_instance_address ? { [ADDRESS_FIELD]: "" } : {}),
      ...(source.needs_client_id ? { [CLIENT_ID_FIELD]: "" } : {}),
      [TOKEN_FIELD]: "",
    },
  });
  // The route's takeover question; *Cancel* and any edit to the form withdraw it.
  const takeover = useTakeoverQuestion(watch);

  async function submit(values: PasteFormValues, confirmTakeover: boolean) {
    setFailure(null);
    try {
      const config = Object.fromEntries(fields.map((field) => [field.name, values[field.name]]));
      const created = await connect.mutateAsync({
        source_type: source.source_type,
        config,
        token: String(values[TOKEN_FIELD]),
        // Only when the field was shown. A readable Source posts none and is named by the probe, as
        // it always was — absent is the one spelling of *the server decides*.
        ...(initialName === null ? {} : { typed_name: String(values[NAME_FIELD]).trim() }),
        // Only when the catalog asked: the server refuses it anywhere else, and requires it here.
        ...(source.needs_instance_address ? { instance_address: String(values[ADDRESS_FIELD]).trim() } : {}),
        // Only when the catalog asked; the secret in the last field is then the client secret.
        ...(source.needs_client_id ? { client_id: String(values[CLIENT_ID_FIELD]).trim() } : {}),
        // Absent rather than `false` when unconfirmed: the two mean the same, and absent is the one
        // spelling that cannot be mistaken for an answer.
        ...(confirmTakeover ? { confirm_webhook_takeover: true } : {}),
      });
      // No `location.assign` and no `authorize_url`: this path leaves the app nowhere. The row is
      // `active` already — the probe ran before the insert — so the Source's own screen is the
      // honest destination, and `replace` keeps Back off a form that has been submitted.
      await navigate({ to: "/sources/$sourceId", params: { sourceId: created.connection_id }, replace: true });
    } catch (error) {
      // The takeover refusal is a question, not a failure — unless its warning does not parse, which
      // falls to the floor sentence.
      if (!takeover.ask(error)) setFailure(error);
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit((values) => submit(values, false))(event)} noValidate>
      {initialName === null ? null : (
        <NameField
          id={`paste-${NAME_FIELD}`}
          registration={register(NAME_FIELD, REQUIRED_TEXT_RULES)}
          missing={errors[NAME_FIELD] !== undefined}
        />
      )}

      {fields.map((field) => (
        <GeneratedField key={field.name} field={field} register={register} invalid={errors[field.name] !== undefined} />
      ))}

      {source.needs_instance_address ? (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={`paste-${ADDRESS_FIELD}`}>
            {copy.sourceConnect.addressLabel}
          </label>
          <p className={styles.fieldHint}>{copy.sourceConnect.addressHint}</p>
          <input
            id={`paste-${ADDRESS_FIELD}`}
            type="url"
            className={styles.fieldControl}
            autoComplete="off"
            maxLength={MAX_INSTANCE_ADDRESS_LENGTH}
            {...register(ADDRESS_FIELD, REQUIRED_TEXT_RULES)}
          />
          {errors[ADDRESS_FIELD] === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {copy.sourceConnect.fieldRequired}
            </p>
          )}
        </div>
      ) : null}

      {source.needs_client_id ? (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={`paste-${CLIENT_ID_FIELD}`}>
            {copy.sourceConnect.clientIdLabel}
          </label>
          <input
            id={`paste-${CLIENT_ID_FIELD}`}
            type="text"
            className={styles.fieldControl}
            autoComplete="off"
            maxLength={MAX_OAUTH_CLIENT_FIELD_LENGTH}
            {...register(CLIENT_ID_FIELD, REQUIRED_TEXT_RULES)}
          />
          {errors[CLIENT_ID_FIELD] === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {copy.sourceConnect.fieldRequired}
            </p>
          )}
        </div>
      ) : null}

      {/* ⚠ **Last.** It is the thing the person is holding in their clipboard and the thing they
          want off the screen fastest, so it is the last thing typed and immediately submitted — and
          everything that has to be *decided* is above it. */}
      <KeyField
        id={`paste-${TOKEN_FIELD}`}
        install={install}
        registration={register(TOKEN_FIELD, { required: true })}
        missing={errors[TOKEN_FIELD] !== undefined}
      />

      <div className={styles.sectionActions}>
        <Button tone="primary" type="submit" disabled={connect.isPending}>
          {connect.isPending ? copy.sourceConnect.connecting : copy.sourceConnect.connect}
        </Button>
      </div>

      {takeover.warning === null ? null : (
        <TakeoverQuestion
          warning={takeover.warning}
          pending={connect.isPending}
          onConfirm={() => void handleSubmit((values) => submit(values, true))()}
          onCancel={takeover.withdraw}
        />
      )}
      {failure === null ? null : <PasteFailure failure={failure} install={install} />}
    </form>
  );
}

/* ══ The database path  ════════════════════════════════════ */

/**
 * ⚠⚠ **A Source reached through a database login — the third panel, keyed on `connect_via`**. The guide beside the form, as the paste path draws it; every word
 * about the database's engine — the steps, the password's label and hint — is the plugin's `install`,
 * and only the form's own frame is typed here, per connect path. Neither this panel nor its branch
 * names an AuthKind or a Source.
 */
function DatabaseConnectPanel({ source }: { readonly source: CatalogSourceWire }) {
  const install = source.install;
  return (
    <div className={styles.connectColumns}>
      {install === null ? null : (
        <Panel>
          <InstallGuide install={install} />
        </Panel>
      )}
      <Panel>
        <DatabaseForm source={source} install={install} />
      </Panel>
    </div>
  );
}

interface DatabaseFormValues {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  tlsMode: DatabaseTlsModeWire;
  /** The pasted CA, sent only on a mode that verifies and only when something is in it. */
  ca: string;
  customCa: boolean;
  /** Through an SSH bastion (§6): the switch and the bastion's three fields. */
  ssh: boolean;
  sshHost: string;
  sshPort: number;
  sshUser: string;
}

const DATABASE_FIELDS_EMPTY: DatabaseFormValues = {
  host: "",
  port: POSTGRES_DEFAULT_PORT,
  database: "",
  user: "",
  password: "",
  tlsMode: "verify-full",
  ca: "",
  customCa: false,
  ssh: false,
  sshHost: "",
  sshPort: SSH_DEFAULT_PORT,
  sshUser: "",
};

/**
 * **The database form: the route, password, TLS and bastion**.
 *
 * - **Pasting a database URL into Host fills the fields**; the string is never sent (premise 6). A string
 *   it cannot read with certainty fills nothing and says so. A field the string does not name, or
 *   names with a placeholder, is left empty for the person. Its `sslmode` picks the TLS mode, the
 *   default when it names none that maps; a CA already pasted and the bastion stay (a string carries
 *   neither).
 * - **The password is never trimmed**: a space, a quote or a backslash is part of it.
 * - **TLS's pairs are checked at the field**, as the server checks them before any socket: an optional custom CA on
 *   either verification mode, none sent on *Encrypt only*, a CA that is certificates and nothing else,
 *   and *No TLS* only through a bastion.
 * - **The bastion** (§6.3–6.5, §8.8): turning it on makes the Vault's key if there is none (ensure) and
 *   shows it with the line to install, built from the typed database host and port; the first Connect
 *   through a bastion answers with its host key, drawn with *Trust and connect*, which sends the same
 *   login with that fingerprint. Any edit withdraws the question.
 * - **Connect is the test**, as on the paste form: the probe runs before any write, so a refusal
 *   leaves every field as it was and names the one mistake, composed with what was sent.
 */
function DatabaseForm({
  source,
  install,
}: {
  readonly source: CatalogSourceWire;
  readonly install: SourceInstallGuideWire | null;
}) {
  const navigate = useNavigate();
  const connect = useConnectDatabase();
  const ensureKey = useEnsureVaultSshKey();
  /** What failed, and what the form held when it was sent — the refusal's sentence is composed with it. */
  const [failure, setFailure] = useState<{ readonly error: unknown; readonly sent: DatabaseLoginSent } | null>(null);
  const [pasteLine, setPasteLine] = useState<string | null>(null);
  const tlsConfigured = useRef(false);

  const {
    register,
    handleSubmit,
    reset,
    getValues,
    setValue,
    setError,
    clearErrors,
    watch,
    formState: { errors },
  } = useForm<DatabaseFormValues>({ defaultValues: DATABASE_FIELDS_EMPTY });
  // The bastion's host-key question; any edit to the form withdraws it.
  const question = useHostKeyQuestion(watch);
  const tunnelled = watch("ssh");
  const sshKey = ensureKey.data?.current ?? null;

  function pasteHost(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData.getData("text/plain");
    if (!/^(?:(?:jdbc:)?postgres(?:ql)?:|[a-z_]+\s*=)/i.test(pasted.trim())) return;
    event.preventDefault();
    const read = readConnectionString(pasted);
    if (read.kind === "unreadable") {
      setPasteLine(copy.databaseConnect.pasteUnreadable);
      return;
    }
    // A pasted configuration keeps its TLS choice, including the parser's conservative default.
    tlsConfigured.current = true;
    const { ca, customCa, ssh, sshHost, sshPort, sshUser } = getValues();
    reset({
      ...DATABASE_FIELDS_EMPTY,
      ...read.fields,
      tlsMode: read.tlsMode ?? DATABASE_FIELDS_EMPTY.tlsMode,
      ca,
      customCa,
      ssh,
      sshHost,
      sshPort,
      sshUser,
    });
    setPasteLine(read.ignoredOthers ? `${copy.databaseConnect.pasteFilled} ${copy.databaseConnect.pasteIgnored}` : copy.databaseConnect.pasteFilled);
  }

  /** The switch: turning it on makes the Vault's key if it has none, so the line can be shown. */
  const sshRegistration = register("ssh", {
    onChange: (event: { target: { checked: boolean } }) => {
      if (event.target.checked) {
        if (!tlsConfigured.current && !getValues("customCa") && getValues("ca").trim() === "") setValue("tlsMode", "off", { shouldValidate: true });
        if (ensureKey.data === undefined && !ensureKey.isPending) ensureKey.mutate();
      } else if (getValues("tlsMode") === "off") {
        setValue("tlsMode", "verify-full", { shouldValidate: true });
      }
    },
  });

  async function submit(values: DatabaseFormValues, hostKey: string | undefined) {
    setFailure(null);
    const host = values.host.trim();
    const ca = caToSend(values.tlsMode, values.ca, values.customCa);
    const sent: DatabaseLoginSent = { host, port: portOrNull(values.port), tlsMode: values.tlsMode, tunnelled: values.ssh };
    try {
      const created = await connect.mutateAsync({
        source_type: source.source_type,
        // Every setting is defaulted; the row limit and the selection are chosen on the Source's page.
        config: {},
        database: {
          host,
          port: values.port,
          name: values.database,
          user: values.user,
          password: values.password,
          tls: ca === undefined ? { mode: values.tlsMode } : { mode: values.tlsMode, ca },
          ssh: values.ssh
            ? {
                host: values.sshHost.trim(),
                port: values.sshPort,
                user: values.sshUser.trim(),
                ...(hostKey === undefined ? {} : { host_key: hostKey }),
              }
            : null,
        },
      });
      await navigate({ to: "/sources/$sourceId", params: { sourceId: created.connection_id }, replace: true });
    } catch (error) {
      // The host key is a question, not a failure — unless its details do not parse, which falls to the floor.
      if (!question.ask(error)) setFailure({ error, sent });
    }
  }

  const reason = failure !== null && isApiFailure(failure.error) ? failure.error.refusalReason() : null;
  const databasePort = watch("port");

  return (
    <form onSubmit={(event) => void handleSubmit((values) => submit(values, undefined))(event)} noValidate>
      <p className={styles.sectionLine}>{tunnelled ? copy.databaseConnect.tunnel : copy.databaseConnect.direct}</p>

      <DatabaseTextField
        id="database-host"
        label={copy.databaseConnect.hostLabel}
        hint={tunnelled ? `${copy.databaseConnect.hostSshHint} ${copy.databaseConnect.hostPasteHint}` : copy.databaseConnect.hostPasteHint}
        registration={register("host", { validate: (value) => value.trim() !== "" })}
        missing={errors.host !== undefined}
        onPaste={pasteHost}
      />
      {pasteLine === null ? null : <p className={styles.fieldHint} role="status">{pasteLine}</p>}

      <PortField id="database-port" label={copy.databaseConnect.portLabel} registration={register("port", { valueAsNumber: true, validate: isPort })} invalid={errors.port !== undefined} />
      <DatabaseTextField id="database-name" label={copy.databaseConnect.databaseLabel} registration={register("database", { required: true })} missing={errors.database !== undefined} />
      <DatabaseTextField id="database-user" label={copy.databaseConnect.userLabel} registration={register("user", { required: true })} missing={errors.user !== undefined} />

      {/* The one field that is a secret, labelled in the plugin's words. */}
      <KeyField id="database-password" install={install} registration={register("password", { required: true })} missing={errors.password !== undefined} />

      <DatabaseTlsSection
        mode={watch("tlsMode")}
        tunnelled={tunnelled}
        modeRegistration={register("tlsMode", { onChange: () => { tlsConfigured.current = true; }, validate: (mode, values) => mode !== "off" || values.ssh })}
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

      <div className={styles.field}>
        <label className={styles.fieldLabel}>
          <input type="checkbox" className={styles.fieldCheckbox} {...sshRegistration} /> {copy.databaseConnect.sshSwitch}
        </label>
      </div>
      {tunnelled ? (
        <>
          <DatabaseTextField
            id="database-ssh-host"
            label={copy.databaseConnect.sshHostLabel}
            registration={register("sshHost", { validate: (value, values) => !values.ssh || value.trim() !== "" })}
            missing={errors.sshHost !== undefined}
          />
          <PortField
            id="database-ssh-port"
            label={copy.databaseConnect.sshPortLabel}
            registration={register("sshPort", { valueAsNumber: true, validate: (value, values) => !values.ssh || isPort(value) })}
            invalid={errors.sshPort !== undefined}
          />
          <DatabaseTextField
            id="database-ssh-user"
            label={copy.databaseConnect.sshUserLabel}
            registration={register("sshUser", { validate: (value, values) => !values.ssh || value.trim() !== "" })}
            missing={errors.sshUser !== undefined}
          />
          {sshKey === null ? (
            ensureKey.isError ? (
              <InlineFailure error={ensureKey.error} />
            ) : (
              <p className={styles.fieldHint} role="status">
                <SkeletonDot />
                {copy.databaseConnect.sshKeyMaking}
              </p>
            )
          ) : (
            <BastionGuide sshKey={sshKey} databaseHost={watch("host").trim()} databasePort={portOrNull(databasePort)} sshUser={watch("sshUser")} />
          )}
        </>
      ) : null}

      <div className={styles.sectionActions}>
        <Button tone="primary" type="submit" disabled={connect.isPending}>
          {connect.isPending ? copy.sourceConnect.connecting : copy.sourceConnect.connect}
        </Button>
      </div>

      {question.hostKey === null ? null : (
        <HostKeyQuestion
          hostKey={question.hostKey}
          pending={connect.isPending}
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
  );
}

function isPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65_535;
}

function PortField({
  id,
  label,
  registration,
  invalid,
}: {
  readonly id: string;
  readonly label: string;
  readonly registration: UseFormRegisterReturn;
  readonly invalid: boolean;
}) {
  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      <input id={id} type="number" min={1} max={65_535} className={styles.fieldControl} {...registration} />
      {invalid ? (
        <p className={styles.fieldError} role="alert">
          {copy.databaseConnect.portInvalid}
        </p>
      ) : null}
    </div>
  );
}

function portOrNull(port: number): number | null {
  return Number.isInteger(port) ? port : null;
}
