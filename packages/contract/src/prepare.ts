import { z } from "zod";

/**
 * **`POST /api/device/prepare`, as `apps/api` serves it**.
 *
 * The body inverts. `{force_full_sync: boolean}` was a *policy* chosen by the only party that
 * cannot price a read; this is `{paths}` — a set of facts the Device already had and never sent.
 * What leaves the client is not the call but the loop, the escalation, and the granularity
 * decision.
 */

/**
 * The cap the server enforces on one list. Exported because the client chunks against
 * it: a pass that missed more paths than this sends several requests rather than one the server
 * refuses. It costs nothing real — misses collapse into units of preparation long before they reach
 * a provider.
 */
export const MAX_PREPARE_PATHS = 1000;

/**
 * Body of `POST /api/device/prepare` — the path carries no `{vaultId}` (the token does), and
 * `force_full_sync` is not accepted under any spelling. At least one path, because an empty list is
 * a request for nothing.
 */
export const prepareRequestSchema = z.object({
  paths: z.array(z.string().min(1).max(1024)).min(1).max(MAX_PREPARE_PATHS),
});

export type PrepareRequestWire = z.infer<typeof prepareRequestSchema>;

/**
 * The four answers, one per path, where the prototype had one status code for everything:
 *
 * | Outcome | Meaning | The Device |
 * |---|---|---|
 * | `queued` | contents pending; Source work may be blocked | waits `retry_after_seconds` |
 * | `available` | present after all | retries the download now |
 * | `gone` | **this path is not in this Device's Manifest** | **deletes it locally** |
 * | `unretrievable` | the object exists; its content will not be handed over | **keeps what it has**, stops asking |
 *
 * ## ⚠ Why the fourth exists, and it is a correctness bug rather than a nicety
 *
 * `gone` carried two facts that justify opposite actions. *"Not in your Manifest"* means the file
 * left the Vault, and deleting the local copy is the whole point. *"We cannot fetch this object's
 * content"* means the file is **still sitting at the provider** — and deleting the local copy for
 * that is exactly the substitution this product exists to refuse: the vendor we are leaving turned
 * *could not fetch* into *was deleted*, and a user's document disappeared off their disk because it
 * had grown too large to export.
 *
 * We shipped the same substitution one layer up. The server answered `gone` for an
 * `Unretrievable` object, the client deleted the local copy, and the CLI printed
 * *"the server no longer has this file; removed it locally"* — a sentence that is false in both
 * halves. Splitting the outcome is what makes the deletion impossible to reach by mistake, rather
 * than making it conditional on a flag somebody must remember to read.
 */
export const prepareOutcomeSchema = z.enum(["queued", "available", "gone", "unretrievable"]);

export type PrepareOutcomeWire = z.infer<typeof prepareOutcomeSchema>;

/**
 * **Why an object's content will never arrive — a closed set, and deliberately not the provider's
 * words**.
 *
 * The server holds Google's own sentence (*"This file is too large to be exported."*) in
 * `manifest_files.unretrievable_reason`, because an operator reading a log wants exactly that. A
 * Device may not have it. A client that renders a provider's string renders text we do not control,
 * cannot translate, cannot keep stable across a provider's copy changes, and cannot stop from
 * carrying a file name or a person's words into a terminal and a log file on disk. So the wire
 * carries a **verdict** and the client owns the sentence.
 *
 * Two values, because two are genuinely distinguishable at the seam that classifies them and both
 * change what a person would do next:
 *
 * - **`too_large`** — the object is bigger than it can be fetched at: past this server's own
 *   ceiling, or past the provider's export limit. Actionable — split the document, and it syncs.
 * - **`refused_by_source`** — the provider would not hand the content over. Not actionable by
 *   shrinking anything; the file has to be looked at where it lives.
 *
 * A third value is added only when a third *action* appears. `refused_by_source` is deliberately
 * the wide one: it is where every reason the server could not name lands, so a provider inventing a
 * new refusal does not need a wire change to be reported honestly.
 */
export const unretrievableReasonSchema = z.enum(["too_large", "refused_by_source"]);

export type UnretrievableReasonWire = z.infer<typeof unretrievableReasonSchema>;

/**
 * `retry_after_seconds` is present on `queued` only: a bounded wait, not an active-job promise.
 * `unretrievable_reason` is present on `unretrievable` only, and it is the whole of what a Device
 * is told about why.
 */
export const prepareResultSchema = z.object({
  path: z.string().min(1),
  outcome: prepareOutcomeSchema,
  retry_after_seconds: z.number().int().nonnegative().optional(),
  unretrievable_reason: unretrievableReasonSchema.optional(),
});

export type PrepareResultWire = z.infer<typeof prepareResultSchema>;

/**
 * `200` response of `POST /api/device/prepare` — a per-path verdict the Device acts on immediately,
 * which is why it is not a `202`.
 *
 * The envelope's `retry_after_seconds` is the interval for the **pass**, not for a file: the Device
 * defers the whole sync. It is `null` when nothing was queued, which is the
 * client's signal to go straight to the next pass rather than honour an interval nothing is waiting
 * for.
 */
export const prepareResponseSchema = z.object({
  results: z.array(prepareResultSchema),
  retry_after_seconds: z.number().int().nonnegative().nullable(),
});

export type PrepareResponseWire = z.infer<typeof prepareResponseSchema>;
