/**
 * `@moat8/client-core` — everything the Moat8 clients do, minus the UI and the OS.
 *
 * The CLI and the desktop app are thin heads over this package: the backend
 * port and its adapters, the sync engine, the pulse loop and the state model all live
 * here, and neither frontend contains a line of sync logic. Nothing in here imports
 * `electron`, reads `process.argv`, or assumes a terminal — paths, secret storage, the
 * clock and the event sink are all injected.
 */

// Types and errors
export type {
  ClientInfo,
  ClientKind,
  InstructionsSnapshot,
  DownloadResult,
  LocalVault,
  ManifestLine,
  ManifestPage,
  PrepareOutcome,
  PrepareReport,
  PrepareResult,
  PulseRefresh,
  PulseResult,
  RefreshState,
} from "./types.js";
export {
  AccountAccessSuspendedError,
  BackendError,
  DeviceCleanupRequiredError,
  EnrollmentError,
  type FatalBackendReason,
  FatalBackendError,
  LocalVaultClaimError,
  VaultLockBusyError,
} from "./errors.js";

// Runtime seams
export {
  type Clock,
  type CoreEvent,
  type EventSink,
  type VaultActivity,
  silentSink,
  systemClock,
} from "./runtime.js";

// The backend port and its one adapter
export type {
  CallOptions,
  ConnectOptions,
  EnrollResult,
  VaultBackend,
  VaultBackendFactory,
} from "./backend/port.js";
export { DEFAULT_BASE_URL, normalizeBaseUrl } from "./backend/http.js";
export {
  DEFAULT_PULSE_INTERVAL_SECONDS,
  type Moat8V1Options,
  createMoat8V1Backend,
} from "./backend/moat8-v1.js";
export { FakeBackend, createFakeBackendFactory } from "./backend/fake.js";

// Local Vault: claim, lock, state, paths
export {
  type ClaimInput,
  type OwnershipClaim,
  assertClaimable,
  claimLocalVault,
  ownsLocalVault,
  readClaim,
} from "./vault/claim.js";
export { type FileLockOptions, type VaultLockOptions, isVaultLocked, withFileLock, withVaultLock } from "./vault/lock.js";
export {
  type DeferredCleanup,
  type TrackedFile,
  type VaultState,
  emptyState,
  loadState,
  saveState,
} from "./vault/state.js";
export {
  LOCK_FILE,
  OWNER_FILE,
  STATE_DIR,
  STATE_FILE,
  capSegment,
  lockPath,
  ownerPath,
  safeRelativePath,
  stateDir,
  statePath,
} from "./vault/paths.js";
export { writeFileAtomic } from "./vault/atomic.js";
export { maskPath, maskWithin } from "./vault/mask-path.js";

// Sync result/configuration; mutations run through SyncSupervisor.
export {
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
  type SyncOnceOptions,
  type SyncResult,
  summarizeSync,
} from "./sync/sync-once.js";
export {
  DEFAULT_REPAIR_WAIT_MS,
  DEFAULT_VERIFY_ATTEMPTS,
  type SyncWithVerificationOptions,
  needsRepair,
} from "./sync/verify.js";

// Pulse
export {
  DEFAULT_FALLBACK_INTERVAL_SECONDS,
  type PulseLoopOptions,
  runPulseLoop,
} from "./pulse/loop.js";
export {
  SyncSupervisor,
  type SupervisedVault,
  type SyncNowOutcome,
  type SyncSupervisorOptions,
  type VaultStatus,
} from "./pulse/supervisor.js";

// Install config and enrollment
export {
  type ConnectedVault,
  type InstallConfig,
  type SecretStore,
  type UpdateSetting,
  addVault,
  createInstallConfig,
  findVault,
  loadInstallConfig,
  randomVaultName,
  removeVault,
  sanitizeLabel,
  saveInstallConfig,
  uniqueLabel,
  uniqueVaultName,
} from "./config.js";
export { type EnrollLocalVaultInput, type EnrollmentStore, EnrollmentPersistenceError } from "./enroll.js";
