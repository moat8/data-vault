/**
 * `@moat8/contract` — the Zod schemas for Moat8's HTTP wire, in the server's own `snake_case`.
 *
 * Three surfaces live here, and they are not the same kind of schema. Their prefixes
 * are **not** written into these files: [`paths.ts`](./paths.js) holds one constant each and is the
 * only copy, because the server, the SPA, the client and the edge router all have to agree on them.
 *
 * - **The Device API (`/api/device/*`)** — `manifest`, `pulse`, `prepare`, `device`. These describe
 *   **`apps/api`**, strictly: one spelling per field, no `looseObject`, no `??` between two
 *   casings. `Moat8V1Backend` in `@moat8/client-core` translates them into the
 *   client's camelCase types.
 *
 *   The tolerant schemas that used to live here described the *prototype* —
 *   `POST /v1/vaults/:id/prepare` with `{force_full_sync}`, `POST /v1/devices/redeem`,
 *   `GET /v1/vaults/:id/manifest`, `accessToken ?? access_token`. They moved to
 *   `@moat8/client-core`'s `backend/legacy-v1.wire.ts` and then left with it: the client no longer
 *   speaks to that server, so neither those schemas nor the tolerant `primitives.ts` they were
 *   built from exist any more. Nothing in `apps/api` imports the strict four either — its DTOs are
 *   camelCase behind a case pipe — so agreement is proved by a test that parses **real response
 *   bodies** from all six Device routes (`apps/api/test/integration/device-wire-contract.test.ts`),
 *   never by a shared import.
 * - **The Dashboard API (`/api/dashboard/*`)** — `dashboard-*`. `apps/web` imports these
 *   **verbatim** and runs no camelCase adapter, so the schema *is* the frontend's type.
 *   They are strict: both halves ship from one commit and both test against these rather than
 *   against each other.
 * - **The browser's session routes (`/api/auth/*`)** — `auth-session`. Same strictness and the same
 *   deployment argument as the Dashboard API.
 *
 * The **error envelope** is shared by both, and by the SPA that branches on `error`.
 *
 * Nothing in this package may import Nest, Node, or `apps/api`: `apps/web` builds it for a browser.
 */

export {
  ANALYTICS_EVENTS,
  type AnalyticsEventName,
  type AnalyticsEventProperties,
  type AnalyticsPlatform,
  analyticsAppVersionSchema,
  analyticsPlatformSchema,
  connectFunnelFailureDetailSchema,
  connectFunnelFailureReasonSchema,
  clientAnalyticsEventSchema,
  READ_FAILURE_KINDS,
  recordAnalyticsEventRequestSchema,
  recordAnalyticsEventResponseSchema,
  requestSourceRequestSchema,
  type RecordAnalyticsEventRequestWire,
  type RequestSourceRequestWire,
} from "./analytics.js";

export { REQUESTABLE_SOURCES } from "./requestable-sources.js";

export {
  manifestLineSchema,
  manifestPageSchema,
  type ManifestLineWire,
  type ManifestPageWire,
} from "./manifest.js";

export {
  pulseRefreshSchema,
  deliveryReportSchema,
  pulseRequestSchema,
  pulseResponseSchema,
  type DeliveryReportWire,
  type PulseRefreshWire,
  type PulseRequestWire,
  type PulseResponseWire,
} from "./pulse.js";

export {
  MAX_PREPARE_PATHS,
  prepareOutcomeSchema,
  prepareRequestSchema,
  prepareResponseSchema,
  prepareResultSchema,
  unretrievableReasonSchema,
  type PrepareOutcomeWire,
  type PrepareRequestWire,
  type PrepareResponseWire,
  type PrepareResultWire,
  type UnretrievableReasonWire,
} from "./prepare.js";

export {
  redeemRequestSchema,
  redeemResponseSchema,
  revokeSelfResponseSchema,
  type RedeemRequestWire,
  type RedeemResponseWire,
  type RevokeSelfResponseWire,
} from "./device.js";

/**
 * The connect path. Unlike everything above it, this describes the
 * **Dashboard** API rather than the Device one, and its consumer is `apps/web` rather than
 * `client-core` — see `connections.ts` for why these schemas are strict where the Device ones are
 * tolerant.
 */
export {
  browseNodeSchema,
  browseResponseSchema,
  catalogResponseSchema,
  catalogSourceSchema,
  connectFailureReasonSchema,
  connectionLimitReachedDetailsSchema,
  connectionNoticeSchema,
  connectionRefusalReasonSchema,
  connectionSchema,
  connectionStateSchema,
  connectOutcomeSchema,
  connectReturnSearchSchema,
  connectViaSchema,
  connectDatabaseRequestSchema,
  connectDatabaseResponseSchema,
  editDatabaseRequestSchema,
  editDatabaseResponseSchema,
  connectWithTokenRequestSchema,
  connectWithTokenResponseSchema,
  CONNECT_OUTCOME_QUERY_PARAMETER,
  CONNECT_VAULT_QUERY_PARAMETER,
  createConnectionRequestSchema,
  createConnectionResponseSchema,
  cursorResetSchema,
  databaseHostSchema,
  databaseLoginSchema,
  databasePasswordSchema,
  databasePortSchema,
  databaseSshSchema,
  databaseTlsModeSchema,
  databaseTlsSchema,
  disconnectResponseSchema,
  ensuredVaultSshKeysResponseSchema,
  MAX_CONNECTION_NAME_LENGTH,
  MAX_DATABASE_CA_BYTES,
  MAX_DATABASE_PASSWORD_LENGTH,
  MAX_INSTANCE_ADDRESS_LENGTH,
  MAX_OAUTH_CLIENT_FIELD_LENGTH,
  MAX_PASTED_TOKEN_LENGTH,
  NODE_SETTINGS_CONFIG_KEY,
  nodeSettingEntrySchema,
  nodeSettingSchema,
  pastedTokenSchema,
  POSTGRES_DEFAULT_PORT,
  POSTGRES_MINIMUM_MAJOR_VERSION,
  postgresNameSchema,
  oauthClientSchema,
  reauthorizeRequestSchema,
  reauthorizeResponseSchema,
  reconnectWithTokenRequestSchema,
  retireVaultSshKeyResponseSchema,
  sourceInstallGuideSchema,
  sourceInstallStepSchema,
  sourceUnavailableReasonSchema,
  SSH_DEFAULT_PORT,
  sshHostKeyFingerprintSchema,
  sshHostKeyUnconfirmedDetailsSchema,
  bastionAuthorizedKeysLine,
  permitOpenTarget,
  sshKeySchema,
  sshUserSchema,
  VAULT_SSH_KEY_COMMENT_USER,
  syncModeReasonSchema,
  updateConnectionConfigRequestSchema,
  updateConnectionConfigResponseSchema,
  vaultSshKeysResponseSchema,
  type BrowseNodeWire,
  type BrowseResponseWire,
  type CatalogResponseWire,
  type CatalogSourceWire,
  type ConnectFailureReason,
  type ConnectionNoticeWire,
  type ConnectionRefusalReason,
  type ConnectionState,
  type ConnectionWire,
  type ConnectOutcome,
  type ConnectReturnSearch,
  type ConnectVia,
  type ConnectDatabaseRequestWire,
  type ConnectDatabaseResponseWire,
  type EditDatabaseRequestWire,
  type EditDatabaseResponseWire,
  type ConnectWithTokenRequestWire,
  type ConnectWithTokenResponseWire,
  type CreateConnectionRequestWire,
  type CreateConnectionResponseWire,
  type DatabaseCaRefusal,
  type DatabaseLoginWire,
  type DatabaseTlsModeWire,
  type DisconnectResponseWire,
  type EnsuredVaultSshKeysResponseWire,
  type NodeSettingEntryWire,
  type NodeSettingWire,
  type OauthClientWire,
  type ReauthorizeRequestWire,
  type ReauthorizeResponseWire,
  type ReconnectWithTokenRequestWire,
  type SourceInstallGuideWire,
  type SourceInstallStepWire,
  type SourceUnavailableReason,
  type SshHostKeyUnconfirmedDetails,
  type SshKeyWire,
  type SyncModeReason,
  type UpdateConnectionConfigRequestWire,
  type UpdateConnectionConfigResponseWire,
  type VaultSshKeysResponseWire,
} from "./connections.js";

/**
 * **Pairing**  — the Owner linking their own account to
 * a bot they connected, with a one-time link. Dashboard API, strict, like the connect surface above.
 */
export {
  createPairingLinkResponseSchema,
  pairedAccountSchema,
  pairingStateResponseSchema,
  setOwnerGateRequestSchema,
  sourcePairingWordsSchema,
  type CreatePairingLinkResponseWire,
  type PairedAccountWire,
  type PairingStateResponseWire,
  type SetOwnerGateRequestWire,
  type SourcePairingWordsWire,
} from "./pairing.js";

/**
 * **The group list**  — every group a bot has heard
 * from, each with its row id alone and one control, *Leave*. Dashboard API, beside pairing.
 */
export {
  ADMISSION_STATES,
  admissionSchema,
  admissionStateSchema,
  admissionsResponseSchema,
  leaveGroupResponseSchema,
  sourceAdmissionWordsSchema,
  type AdmissionStateWire,
  type AdmissionWire,
  type AdmissionsResponseWire,
  type SourceAdmissionWordsWire,
} from "./admissions.js";

export {
  apiErrorCodeSchema,
  errorEnvelopeSchema,
  horizonNarrowingDetailsSchema,
  missingGrantsDetailsSchema,
  rateLimitedDetailsSchema,
  stepUpRequiredDetailsSchema,
  webhookTakeoverDetailsSchema,
  type ApiErrorCode,
  type ErrorEnvelope,
  type MissingGrantsDetails,
  type HorizonNarrowingDetails,
  type RateLimitedDetails,
  type StepUpRequiredDetails,
  type WebhookTakeoverDetails,
} from "./error-envelope.js";

export { isoTimestamp, nullableIsoTimestamp, wireCount } from "./dashboard-primitives.js";

export {
  DASHBOARD_CONNECTION_STATES,
  dashboardConnectionDetailResponseSchema,
  dashboardConnectionSchema,
  dashboardConnectionStateSchema,
  dashboardConnectionsResponseSchema,
  dashboardVaultLineSchema,
  dashboardVaultSchema,
  disconnectConnectionRequestSchema,
  type DashboardConnectionDetailResponseWire,
  type DashboardConnectionState,
  type DashboardConnectionWire,
  type DashboardConnectionsResponseWire,
  type DashboardVaultLineWire,
  type DashboardVaultWire,
  type DisconnectConnectionRequestWire,
} from "./dashboard-connections.js";

export {
  ALL_CONNECTIONS,
  DEVICE_NAME_MAX_LENGTH,
  FILE_FILTER_MAX_ENTRIES,
  FILE_FILTER_MAX_LENGTH,
  cancelSetupCodeResponseSchema,
  connectionScopeSchema,
  clientKindSchema,
  type ClientKindWire,
  dashboardDeviceSchema,
  dashboardDevicesResponseSchema,
  dashboardSetupCodeSchema,
  deviceNameSchema,
  fileFilterSchema,
  fileFiltersSchema,
  mintSetupCodeRequestSchema,
  mintSetupCodeResponseSchema,
  optionalDeviceNameSchema,
  renameDeviceRequestSchema,
  renameDeviceResponseSchema,
  revokeDeviceRequestSchema,
  revokeDeviceResponseSchema,
  type CancelSetupCodeResponseWire,
  type ConnectionScopeWire,
  type DashboardDeviceWire,
  type DashboardDevicesResponseWire,
  type DashboardSetupCodeWire,
  type FileFilterWire,
  type FileFiltersWire,
  type MintSetupCodeRequestWire,
  type MintSetupCodeResponseWire,
  type RenameDeviceRequestWire,
  type RenameDeviceResponseWire,
  type RevokeDeviceResponseWire,
} from "./dashboard-devices.js";

export {
  dashboardAccountResponseSchema,
  completePlanChoiceRequestSchema,
  completePlanChoiceResponseSchema,
  type CompletePlanChoiceResponseWire,
  dashboardSessionSchema,
  dashboardSessionsResponseSchema,
  revokeSessionResponseSchema,
  setAnalyticsObjectionRequestSchema,
  setAnalyticsObjectionResponseSchema,
  type DashboardAccountResponseWire,
  type DashboardSessionWire,
  type DashboardSessionsResponseWire,
  type SetAnalyticsObjectionRequestWire,
} from "./dashboard-account.js";

export {
  createVaultRequestSchema,
  DASHBOARD_CURRENT_VAULT_PATH,
  DASHBOARD_VAULTS_PATH,
  vaultEntrySchema,
  vaultSummarySchema,
  dashboardVaultsResponseSchema,
  normalizeVaultName,
  renameVaultRequestSchema,
  switchVaultRequestSchema,
  switchVaultResponseSchema,
  deleteVaultResponseSchema,
  VAULT_NAME_MAX_LENGTH,
  VAULT_LIMIT,
  type CreateVaultRequestWire,
  type VaultEntryWire,
  type VaultSummaryWire,
  type DashboardVaultsResponseWire,
  type RenameVaultRequestWire,
  type SwitchVaultRequestWire,
} from "./dashboard-vaults.js";

export {
  ACCOUNT_ID_HEADER,
  ASSISTANT_GRANT_HEADER,
  authSessionResponseSchema,
  logoutResponseSchema,
  terminateAllSessionsResponseSchema,
  type AuthSessionWire,
  type TerminateAllSessionsWire,
  signInReasonSchema,
  type SignInReason,
} from "./auth-session.js";
export {
  emailSignInRequestSchema,
  emailSignInRequestResponseSchema,
  emailSignInConfirmSchema,
  emailSignInConfirmResponseSchema,
  type EmailSignInRequestWire,
  type EmailSignInRequestResponseWire,
  type EmailSignInConfirmWire,
  type EmailSignInConfirmResponseWire,
  signInMethodsResponseSchema,
  type SignInMethodsWire,
} from "./auth-email.js";
export {
  stepUpEmailRequestResponseSchema,
  stepUpEmailConfirmSchema,
  stepUpEmailConfirmResponseSchema,
  stepUpWindowReasonSchema,
  type StepUpEmailRequestResponseWire,
  type StepUpEmailConfirmWire,
  type StepUpEmailConfirmResponseWire,
  type StepUpWindowReason,
} from "./auth-step-up.js";

export {
  MAX_SUPPORT_SUMMARY_LENGTH,
  MAX_SUPPORT_MESSAGE_LENGTH,
  supportRequestStateSchema,
  supportRequestTypeSchema,
  supportInlineSchema,
  supportBlockSchema,
  supportRequestsResponseSchema,
  supportMessageSchema,
  supportRequestResponseSchema,
  openSupportRequestSchema,
  openSupportRequestResponseSchema,
  replyToSupportRequestSchema,
  type SupportRequestState,
  type SupportRequestType,
  type SupportInline,
  type SupportBlock,
  type SupportRequestsResponseWire,
  type SupportMessageWire,
  type SupportRequestResponseWire,
  type OpenSupportRequestWire,
  type ReplyToSupportRequestWire,
} from "./assistant-support.js";

export {
  API_BASE_PATH,
  APP_BASE_PATH,
  ASSISTANT_PATH,
  AUTH_BASE_PATH,
  CLI_INSTALL_PATH,
  DASHBOARD_API_BASE_PATH,
  DEVICE_API_BASE_PATH,
  DOWNLOAD_MAC_API_PATH,
  DOWNLOAD_MAC_PATH,
  DOWNLOAD_WINDOWS_API_PATH,
  DOWNLOAD_WINDOWS_PATH,
  EMAIL_SIGN_IN_CONFIRM_PATH,
  EMAIL_SIGN_IN_LINK_PATH,
  EMAIL_SIGN_IN_REQUEST_PATH,
  SIGN_IN_METHODS_PATH,
  OAUTH_CALLBACK_PATH,
  MICROSOFT_ADMIN_CONSENT_PATH,
  MICROSOFT_ADMIN_CONSENT_START_PATH,
  SIGN_IN_PAGE_PATH,
  STEP_UP_PATH,
  STEP_UP_WINDOW_PATH,
  STEP_UP_EMAIL_REQUEST_PATH,
  STEP_UP_EMAIL_CONFIRM_PATH,
  STEP_UP_EMAIL_LINK_PATH,
  STEP_UP_DONE_PATH,
  STEP_UP_WINDOW_NAME,
  TELEGRAM_WEBHOOK_PATH,
  VAULT_HEADER,
} from "./paths.js";
export * from "./billing.js";

export { MAX_INSTRUCTIONS_BODY_BYTES, instructionsSnapshotSchema, type InstructionsSnapshotWire } from "./instructions.js";

export { connectionTariffPausedDetailsSchema, connectionSelectionStaleDetailsSchema, quotaSelectionRequestSchema, quotaSelectionResponseSchema, type QuotaSelectionRequest, type QuotaSelectionResponse } from "./quota-selection.js";

export { archiveStatusSchema, rereadHistoryRequestSchema, rereadHistoryResponseSchema, rereadHistoryRefusalDetailsSchema, type ArchiveStatusWire, type RereadHistoryResponseWire, type RereadHistoryRefusalReason } from "./slack-history.js";

export { PLATFORM_API_BASE_PATH, OAUTH_BASE_PATH, OAUTH_CONSENT_PATH } from "./paths.js";
export { dashboardAppsResponseSchema, revokeApplicationResponseSchema, type DashboardApplicationWire, platformScopeSchema, platformConnectionsResponseSchema, platformSetupCodeRequestSchema, platformSetupCodeResponseSchema, oauthConsentDetailsSchema, oauthConsentDecisionSchema, oauthConsentDecisionResponseSchema } from "./platform.js";

export { replaceDeviceScopeRequestSchema, replaceDeviceScopeResponseSchema, deviceScopeKey, type ReplaceDeviceScopeRequestWire, type ReplaceDeviceScopeResponseWire } from "./dashboard-devices.js";

export * from "./source-operations.js";
