import type {
  DashboardConnectionWire,
  DashboardDeviceWire,
  DashboardSetupCodeWire,
  DashboardVaultLineWire,
} from "@moat8/contract";

/**
 * **How far a Vault is from doing its job, derived from two reads and stored nowhere**.
 *
 * First run is a *fact about the Vault*, not a flag on the person. `GET /api/dashboard/connections`
 * and `GET /api/dashboard/devices` already say whether anything is being read and whether anything
 * is receiving it, so the whole of `/start` — which step is current, which are done, whether the
 * notice appears — is a function of those two answers. That is what keeps the flow honest in the
 * three cases a stored flag gets wrong:
 *
 * - somebody who finished setup in another browser is not shown a wizard here. - somebody who turned their last computer off *is* told again. because it is true again. - nothing has to be written to storage.
 *
 * ## The order is a source first, then a computer — and it is the reverse of the prototype's
 *
 * The prototype put *install the app* first, on the argument that a Vault with sources and no
 * computer looks finished and delivers nothing. Asking
 * for a download before anything has been shown to work is the part of that flow people bounce off.
 * So connecting comes first, the download is asked for once there is something to deliver, and the
 * half-finished state the prototype was defending against is caught by `SetupNotice` instead —
 * which says the same sentence at the moment it is true, rather than pre-emptively.
 *
 * ## *Complete* is not *files have arrived*, and the last step says which
 *
 * `complete` means a source and a linked computer, and a linked computer has delivered nothing
 * yet. The last step used to say *You are
 * set up* the moment the Device row existed, which was the one screen in the flow that claimed more
 * than it knew. `arrival()` below is what it says instead, and it is a function of the same reads
 * plus one served fact, `files_confirmed_at` — still nothing stored, and `setupState()`'s four
 * values are untouched, because *what is missing* (`SetupNotice`'s question) did not change.
 */

/**
 * The four states, in the order the product needs them.
 *
 * `nothing-yet` and `needs-a-source` reach the same step on `/start`; they are separate because the
 * **notice** must not fire on an untouched Vault, where the Sources screen's own empty state is
 * already the invitation and a second one beside it would be two links saying one thing.
 */
export type SetupState = "nothing-yet" | "needs-a-source" | "needs-a-computer" | "complete";

export interface SetupFacts {
  readonly connections: readonly DashboardConnectionWire[];
  readonly devices: readonly DashboardDeviceWire[];
}

/**
 * A turned-off Device is not a Device that receives files, so it does not count towards setup. The
 * row stays on `/devices` as the record that it existed; here it is simply absent.
 *
 * A `connecting` Connection **does not** count, because the wire never carries one. The sweep hard-deletes an
 * unfinished first connect ~15 minutes later, pulling step two out from under whoever stood on it.
 * With the row off the wire, the count holds only Sources that connected, and nothing is taken back.
 */
export function setupState({ connections, devices }: SetupFacts): SetupState {
  const hasSource = connections.length > 0;
  const hasComputer = devices.some((device) => device.revoked_at === null);

  if (hasSource && hasComputer) return "complete";
  if (hasSource) return "needs-a-computer";
  if (hasComputer) return "needs-a-source";
  return "nothing-yet";
}

/**
 * **Has this Vault never been set up at all?** — what sends `/` to `/start`.
 *
 * Not `setupState() === "nothing-yet"`, and the difference is the whole point: a Connection is
 * deleted outright when it is disconnected, but a Device row survives being turned off.
 * So *no source and no computer, not even a turned-off one* is the one fact that separates a new
 * Vault from somebody who set it up and later disconnected every source — who gets the empty
 * Sources screen, not onboarding again.
 */
export function neverSetUp({ connections, devices }: SetupFacts): boolean {
  return connections.length === 0 && devices.length === 0;
}

/**
 * **How far the files have got, once both halves are there**. The last step of `/start`
 * renders this and nothing else, and every value is a fact the server served rather than a guess:
 *
 * | value | the fact |
 * | --- | --- |
 * | `arrived` | a linked computer said files are on its disk (`files_confirmed_at`) |
 * | `not-running` | no linked computer has ever checked in, or none is checking in now (the Vault line is `cold`) |
 * | `on-the-way` | a source has been read, so there is something for the computer to fetch |
 * | `reading` | a computer is running and nothing has been read yet |
 *
 * **`arrived` outranks everything**, a switched-off laptop included: the files it confirmed are on
 * its disk whether or not it is running this minute, and this screen is about first arrival rather
 * than about liveness — that is the Sources screen's line. **`not-running` outranks the reads**,
 * because files reach only a computer that is running. A newly connected source is read once without
 * one, so the step still says when the sources have been read —
 * {@link sourcesRead} — beside the one thing left to do.
 *
 * Only the `cold` variant of the Vault line is read, and only as *nobody is collecting*. The line's
 * own precedence puts `needs_reconnect` above `cold`, so a Vault that is both reads as running here;
 * that one is the Sources screen's to say, and the files do not arrive either way.
 *
 * A client that predates delivery reports (before 2026-09-09) never sends one, so its computer stays
 * `on-the-way` here. That is the honest answer about what the server knows, not about what is on the
 * disk.
 */
export type Arrival = "not-running" | "reading" | "on-the-way" | "arrived";

/**
 * **Has any source been read at least once?** Shown beside `not-running`, where {@link arrival} does
 * not carry it.
 */
export function sourcesRead(connections: readonly DashboardConnectionWire[]): boolean {
  return connections.some((connection) => connection.last_read_at !== null);
}

export interface ArrivalFacts extends SetupFacts {
  /** The Sources screen's line, ranked on the server. Only whether it is `cold` is read. */
  readonly vaultLine: DashboardVaultLineWire;
}

export function arrival({ connections, devices, vaultLine }: ArrivalFacts): Arrival {
  const linked = devices.filter((device) => device.revoked_at === null);
  if (linked.some((device) => device.files_confirmed_at !== null)) return "arrived";
  if (!linked.some((device) => device.last_pulse_at !== null) || vaultLine.kind === "cold") return "not-running";
  if (sourcesRead(connections)) return "on-the-way";
  return "reading";
}

/** The two states where exactly one half is missing — the only ones `SetupNotice` speaks in. */
export function setupIsHalfDone(state: SetupState): state is "needs-a-source" | "needs-a-computer" {
  return state === "needs-a-source" || state === "needs-a-computer";
}

/**
 * Is a code already out there waiting to be used?
 *
 * `/start`'s second step reads this so a person who minted one on `/devices/new` and wandered back
 * is not offered a second. Minting again is not destructive — the old code stays valid until it
 * expires — but handing somebody two live secrets to choose between, when one of them is already in
 * their clipboard, is a screen that has stopped paying attention.
 */
export function hasCodeWaiting(codes: readonly DashboardSetupCodeWire[]): boolean {
  return codes.length > 0;
}
