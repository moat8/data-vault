import { z } from "zod";

/**
 * **`POST /api/device/pulse`, as `apps/api` serves it**.
 *
 * The path lost its `{vaultId}` segment and the response lost every tolerance. The shape is
 * otherwise the one the shipped loop already acts on, field for field — this describes the server
 * the loop meets, it does not redesign it.
 */

/**
 * Body of `POST /api/device/pulse`.
 *
 * `manifest_version` is **required and nullable**: `null` is a Device that has never synced this
 * Vault, and omitting the field is a client that did not read the contract. `platform` and
 * `version` are accepted, bounded, and read by nothing — the version that matters is the
 * `x-moat8-client-version` header the floor guard checks.
 */
/**
 * **What a Device reports about the sync it has just finished**. Optional, and additive by construction: a client
 * that predates this field keeps working, and the server treats its silence as "not confirmed"
 * rather than as zero delivered.
 *
 * Counts, never a list. The alternative — a line per file — would put a hash of the person's own
 * content on the server for every Device that holds it, and the client is forbidden per-file
 * bookkeeping in the first place.
 *
 * ⚠ **Every number is bounded here, at the edge.** They arrive from outside and end up in the
 * delivered share a manager reads; a report that does not fit is refused whole rather than
 * clamped, because a clamped number is a wrong number that looks right.
 */
const reportedCount = z.number().int().min(0).max(10_000_000);

export const deliveryReportSchema = z.object({
  /** The Manifest version this pass was synced to — the server's own counter, and the key it dedupes on. */
  manifest_version: z.string().min(1).max(64),
  /** Rows the server listed for this pass. */
  listed: reportedCount,
  /** Rows this pass wrote to disk. */
  written: reportedCount,
  /** Rows already on disk before this pass — delivered earlier, and still there. */
  present: reportedCount,
  /** Rows whose bytes this pass could not get. */
  missing: reportedCount,
  failed: reportedCount,
  too_large: reportedCount,
  /**
   * When the pass ended, by the **Device's** clock. Kept for a person reading a row; never used to
   * place the report in time, and never part of the dedupe key — both of those are `received_at`
   * and the Manifest version, which are ours.
   */
  finished_at: z.string().min(1).max(64),
});

export type DeliveryReportWire = z.infer<typeof deliveryReportSchema>;

export const pulseRequestSchema = z.object({
  manifest_version: z.string().max(64).nullable(),
  platform: z.string().max(64).optional(),
  version: z.string().max(64).optional(),
  last_sync: deliveryReportSchema.optional(),
});

export type PulseRequestWire = z.infer<typeof pulseRequestSchema>;

/**
 * @deprecated **The whole object**. Since a Vault's refresh became a
 * fan-out plus a job per Connection, none of its fields can say anything useful, and **no new code
 * may take any of them as a source of truth**. It stays on the wire, byte-compatible, because
 * removing a required field fails an old Device's parse of the whole pulse; it leaves
 * with the first `/v2` or client-version floor raise that happens for a real reason.
 *
 * The state is a closed enum with no `.catch("idle")`: inside a version, changes are additive only,
 * so a fourth state is a `/v2` and not something to degrade quietly.
 */
export const pulseRefreshSchema = z.object({
  /**
   * @deprecated The state of the Vault's fan-out job, which lives for milliseconds — `idle` on almost
   * every pulse. Replaced by the dashboard's per-Connection `reading`; a Device acts on `status`.
   */
  state: z.enum(["idle", "queued", "running"]),
  /**
   * @deprecated Whether this pulse joined that same short-lived job — almost always `false`.
   * Replaced by nothing: coalescing is BullMQ's job id, and no reader ever acted on this.
   */
  reused: z.boolean(),
  /**
   * @deprecated **Always `null`**: `vaults.last_refresh_at` is dropped.
   * Replaced by each Connection's `last_read_at` / `last_read_failed_at` on the dashboard.
   */
  last_refresh_at: z.string().min(1).nullable(),
});

export type PulseRefreshWire = z.infer<typeof pulseRefreshSchema>;

/**
 * Response of `POST /api/device/pulse`.
 *
 * `status` is the change poll ("am I behind?"); `refresh` reports what the demand signal triggered
 * server-side; `pulse_interval_seconds` is the server pacing this Device, and it is always present,
 * so the fleet is steerable. `refresh` and `retry_after_seconds` are deprecated, kept only so an
 * unmodified Device still parses the response. A nonzero Manifest version also moves when processing
 * resumes or a valid landing restores referenced Buffer bytes, even with unchanged rows/hashes.
 * Equality means no new signal; it does not assert that all listed contents reached the Device.
 */
export const pulseResponseSchema = z.object({
  instructions_version: z.string().min(1).max(64).optional(),
  status: z.enum(["behind", "up_to_date"]),
  manifest_version: z.string().min(1),
  refresh: pulseRefreshSchema,
  pulse_interval_seconds: z.number().int().positive(),
  /**
   * @deprecated  Non-null only while `refresh.state` is
   * `running`, so almost never. Replaced by `pulse_interval_seconds`, which is how long to wait.
   */
  retry_after_seconds: z.number().int().nonnegative().nullable(),
});

export type PulseResponseWire = z.infer<typeof pulseResponseSchema>;
