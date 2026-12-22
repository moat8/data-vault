import { useState } from "react";
import { useForm } from "react-hook-form";
import type { CatalogSourceWire } from "@moat8/contract";
import { useUpgradeSourcePermissions } from "../dashboard/queries.js";
import { Panel } from "../ui/Card.js";
import { Button } from "../ui/Button.js";
import { InlineFailure } from "../ui/Failure.js";
import { OwnOauthClientFields } from "./source-connect.js";
import { KeyField } from "./paste-key.js";
import { copy } from "../copy.js";
import styles from "./screens.module.css";

type Props = {sourceId: string; permissions: NonNullable<CatalogSourceWire["operation_permissions"]>; needsOwnClient: boolean};

export function SourceOperationPermissions(props: Props) {
  return <PermissionForm key={props.sourceId} {...props} />;
}

function PermissionForm({sourceId, permissions, needsOwnClient}: Props) {
  const upgrade = useUpgradeSourcePermissions(sourceId);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [leaving, setLeaving] = useState(false);
  const {register, handleSubmit, formState: {errors}} = useForm({defaultValues: {clientId: "", clientSecret: "", token: ""}});
  if (!permissions.enabled || !permissions.families.length) return null;
  const selected = Object.entries(choices).filter(([,profile]) => profile).map(([family, profile]) => ({family, profile}));
  const manual = selected.length > 0 && selected.every(choice => permissions.families.find(family => family.family === choice.family)?.flow === "manual");
  return <Panel>
    <h2 className={styles.sectionTitle}>{copy.operationPermissions.title}</h2>
    <p className={styles.sectionLine}>{copy.operationPermissions.explainer}</p>
    <p className={styles.sectionLine}>{copy.operationPermissions.rollback}</p>
    <form onSubmit={event => void handleSubmit(async values => {
      const result = await upgrade.mutateAsync({choices: selected, ...(manual ? {token: values.token} : needsOwnClient ? {oauth_client: {client_id: values.clientId, client_secret: values.clientSecret}} : {})}).catch(() => undefined);
      if (result && "authorize_url" in result) {setLeaving(true); globalThis.location.assign(result.authorize_url);}
    })(event)}>
      {permissions.families.map(family => <fieldset key={family.family} disabled={upgrade.isPending || leaving}>
        <legend>{family.description}</legend>
        {family.instructions ? <p>{family.instructions}</p> : null}
          <label className={styles.fieldLabel} htmlFor={`permission-${family.family}`}>{copy.operationPermissions.profile}</label>
          <select className={styles.fieldControl} id={`permission-${family.family}`} value={choices[family.family] ?? ""} onChange={event => setChoices({...choices, [family.family]: event.target.value})}>
            <option value="">{copy.operationPermissions.choose}</option>
            {family.profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.description}</option>)}
          </select>
      </fieldset>)}
      {manual ? <KeyField id="upgrade-token" install={null} registration={register("token", {required: manual})} missing={!!errors.token} /> : null}
      {needsOwnClient && !manual ? <OwnOauthClientFields idPrefix="operation-upgrade" clientIdRegistration={register("clientId", {required: !manual})} clientSecretRegistration={register("clientSecret", {required: !manual})} clientIdMissing={!!errors.clientId} clientSecretMissing={!!errors.clientSecret} /> : null}
      <div className={styles.sectionActions}><Button type="submit" disabled={!selected.length || upgrade.isPending || leaving}>{manual ? copy.operationPermissions.save : copy.operationPermissions.continue}</Button></div>
    </form>
    {upgrade.isSuccess && "connection_id" in upgrade.data ? <p role="status">{copy.operationPermissions.updated}</p> : null}
    {upgrade.isError ? <InlineFailure error={upgrade.error} /> : null}
  </Panel>;
}
