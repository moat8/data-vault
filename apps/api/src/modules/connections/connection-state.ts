import { z } from "zod";

/**
 * **The four Connection states, and the only transitions between them**.
 *
 * Four, exactly, because each one asks something different of the human:
 *
 * | State | Meaning | What the user does |
 * |---|---|---|
 * | `connecting` | The flow has started; no credential yet. | Wait, or start over. |
 * | `active` | A live Credential is attached. | Nothing. |
 * | `needs_reconnect` | The Credential is dead — revoked, expired, `invalid_grant`. | Reconnect. |
 * | `disconnected` | The user disconnected it deliberately. | Nothing, or reconnect. |
 *
 * **`text` at the database, a Zod union at every boundary**. Not a
 * Postgres enum: altering one is the single routinely painful migration in this stack, and this
 * machine is expected to gain members (a `suspended` for a Source we have rate-limited out of
 * existence is the obvious fifth).
 *
 * ## A Connection outlives its Credential, and that is what the table below is shaped by
 *
 * A dead token moves a Connection to `needs_reconnect`; it does **not** end it. Reconnecting swaps
 * the attachment and **moves no file on disk** — same Connection id, same paths, same Manifest
 * rows. The prototype tombstoned a Connection's entire artifact set on revocation, which meant a
 * token expiring deleted a person's whole mailbox from their machine and downloaded it again.
 */

export const CONNECTION_STATES = ["connecting", "active", "needs_reconnect", "disconnected"] as const;

export type ConnectionState = (typeof CONNECTION_STATES)[number];

/** The only definition of the state vocabulary, used to validate a row on the way out of the database. */
export const connectionStateSchema = z.enum(CONNECTION_STATES);

/**
 * The transition table, as data.
 *
 * It is a table rather than a chain of `if`s for the same reason `connectionScopeSchema` is a
 * schema rather than a series of checks: "which moves are legal" is then answerable by reading one
 * value, and adding a state is adding a row.
 *
 * - `connecting → active` — a credential was attached. The only way into `active` from a new flow.
 * - `connecting → disconnected` — the user abandoned a flow, or a `state` record expired.
 * - `active → needs_reconnect` — **written by the Source Runtime and nothing else**.
 * - `active → connecting` — re-authorizing a Connection that still works (a scope change). Legal,
 *   and it must be, or widening a grant would mean disconnecting first and losing the files.
 * - `needs_reconnect → active` — the reconnect landed. This is the transition that must not move a
 *   file, and `ConnectionLifecycleService.reconnect` is where that is enforced.
 * - `needs_reconnect → connecting` — the reconnect flow started but has not completed.
 * - `* → disconnected` — deliberate, and it hard-deletes the Connection's Manifest rows and Buffer
 *   objects.
 * - `disconnected → connecting` — reconnecting something the user had ended. It is a fresh flow; the
 *   files were deleted and will be re-exported. ⚠ **That last clause is a claim about a column, and
 *   until this branch nothing made it true.** The purge empties the Manifest and leaves the row's
 *   `cursor` — so the first read after the reconnect asked *what has changed since* a position whose
 *   objects had all been deleted, and for a census Source (whose cursor is a *quiescence token*
 *   compared for equality against the provider's current state ) it did not even ask: an
 *   unchanged mailbox matched, the census was declined, and the Vault stayed empty with nothing on
 *   the dashboard saying so. `ConnectionLifecycleService.disconnect` and `beginReconnect` both call
 *   `ConnectionsRepository.forgetReadPosition` for that reason — **a Connection whose files were
 *   purged must not carry a position claiming its corpus is already known** — and this bullet is
 *   what they are keeping honest.
 *
 * Absent on purpose: `disconnected → active` (there is no credential to be still attached after a
 * disconnect deleted it) and `connecting → needs_reconnect` (a flow that never completed did not
 * have a credential that could die).
 */
const ALLOWED_TRANSITIONS: Readonly<Record<ConnectionState, readonly ConnectionState[]>> = {
  connecting: ["active", "disconnected"],
  active: ["needs_reconnect", "connecting", "disconnected"],
  needs_reconnect: ["active", "connecting", "disconnected"],
  disconnected: ["connecting"],
};

export function canTransition(from: ConnectionState, to: ConnectionState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Thrown by `requireTransition`. Named so a caller can answer 409 rather than 500. */
export class InvalidConnectionTransition extends Error {
  readonly from: ConnectionState;
  readonly to: ConnectionState;

  constructor(from: ConnectionState, to: ConnectionState) {
    super(
      `a Connection cannot move from ${from} to ${to} — the legal moves from ${from} are ` +
        `${ALLOWED_TRANSITIONS[from].join(", ") || "(none)"}`,
    );
    this.name = "InvalidConnectionTransition";
    this.from = from;
    this.to = to;
  }
}

/**
 * Fail closed: an illegal move throws rather than being silently ignored or silently applied.
 * Every write of `connections.state` in this codebase goes through here first, which is what makes
 * the table above the machine rather than a description of one.
 */
export function requireTransition(from: ConnectionState, to: ConnectionState): void {
  if (!canTransition(from, to)) throw new InvalidConnectionTransition(from, to);
}

/** Reads a stored `state` value. Fail closed: an unknown string is not a state. */
export function parseConnectionState(value: unknown): ConnectionState {
  const parsed = connectionStateSchema.safeParse(value);
  if (!parsed.success) {
    throw new TypeError(`connections.state holds a value that is not a Connection state: ${JSON.stringify(value)}`);
  }
  return parsed.data;
}
