import type { DashboardVaultLineWire } from "@moat8/contract";
import { copy } from "../copy.js";

/**
 * The server ranked it, this renders it**.
 *
 * The precedence — `needs_reconnect` first, then cold, then a failed read, then the quiet line —
 * encodes two judgements (that cold outranks failure because with nothing running a stale read is
 * evidence of nothing, and that `needs_reconnect` outranks cold because it is true regardless of who
 * is collecting). Both are made **once, on the server**, and this switch re-decides neither: it
 * reads `kind` and says the matching sentence.
 *
 * That is why the switch is exhaustive over the discriminated union rather than a chain of
 * conditions over counts. A client that received four booleans would be re-making both judgements,
 * differently, the first time somebody added a variant — and the card and the line would then be
 * able to disagree about one moment.
 *
 * **Only `needs_reconnect` is a problem**: it is the only variant coloured, and in pass
 * 1 no variant carries an action — see `screens/sources.tsx` for why the `Reconnect` button is not
 * shipped yet.
 */

export function vaultLineIsProblem(line: DashboardVaultLineWire): boolean {
  return line.kind === "needs_reconnect";
}

export function vaultLineSentence(line: DashboardVaultLineWire): string {
  switch (line.kind) {
    case "needs_reconnect":
      return copy.sources.vaultNeedsReconnect(line.needs_reconnect_count, line.connection_count, line.source_name);
    case "cold":
      return copy.sources.vaultCold;
    case "read_failed":
      return copy.sources.vaultReadFailed(line.read_failed_count, line.connection_count);
    case "all_connected":
      return copy.sources.vaultAllConnected(line.connection_count);
  }
}
